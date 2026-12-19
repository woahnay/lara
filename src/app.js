import 'dotenv/config';
import { Client, Collection, GatewayIntentBits } from 'discord.js';
import { REST } from '@discordjs/rest';
import express from 'express';
import cron from 'node-cron';

import config from './config/application.js';
import { initializeDatabase } from './utils/database.js';
import { getGuildConfig } from './services/config/guildConfig.js';
import { getServerCounters, saveServerCounters, updateCounter } from './services/serverstatsService.js';
import { logger, startupLog, shutdownLog } from './utils/logger.js';
import { checkBirthdays } from './services/birthdayService.js';
import { checkGiveaways } from './services/giveawayService.js';
import { loadCommands, registerCommands as registerSlashCommands } from './handlers/loaders/commandLoader.js';
import { runSafeTask, handleTaskError, ErrorCodes } from './utils/errorHandler.js';
import { initializeMusic } from './services/music/riffySetup.js';
import { shutdownMusic } from './services/music/playerHandler.js';
import pkg from '../package.json' with { type: 'json' };
import { EXPECTED_SCHEMA_VERSION, EXPECTED_SCHEMA_LABEL } from './config/database/schemaVersion.js';

class TitanBot extends Client {
  constructor() {
    super({
      intents: [
        
        GatewayIntentBits.Guilds,                        
        GatewayIntentBits.GuildMembers,                 

        GatewayIntentBits.GuildMessages,                
        GatewayIntentBits.GuildMessageReactions,        
        GatewayIntentBits.MessageContent,               
        GatewayIntentBits.DirectMessages,

        GatewayIntentBits.GuildVoiceStates,             

        GatewayIntentBits.GuildBans,                    
      ],
    });

    this.config = config;
    this.commands = new Collection();
    this.events = new Collection();
    this.buttons = new Collection();
    this.selectMenus = new Collection();
    this.modals = new Collection();
    this.cooldowns = new Collection();
    this.db = null;
    this.rest = new REST({ version: '10' }).setToken(config.bot.token);
  }

  async start() {
    try {
      startupLog('Starting TitanBot...');
      await new Promise(resolve => setTimeout(resolve, 1000));
      
      startupLog('Initializing database...');
      const dbInstance = await initializeDatabase();
      this.db = dbInstance.db;

      // Check database status and report
      const dbStatus = this.db.getStatus();
      if (dbStatus.isDegraded) {
        logger.warn('');
        logger.warn('╔═══════════════════════════════════════════════════════╗');
        logger.warn('║ ⚠️  DATABASE RUNNING IN DEGRADED MODE                 ║');
        logger.warn('║                                                       ║');
        logger.warn('║ Connection: In-Memory Storage (PostgreSQL unavailable)║');
        logger.warn('║ Data Persistence: DISABLED - data lost on restart    ║');
        logger.warn('║ Action Required: Fix PostgreSQL and restart bot      ║');
        logger.warn('╚═══════════════════════════════════════════════════════╝');
        logger.warn('');
      } else {
        startupLog(`✅ Database Status: ${dbStatus.connectionType} (fully operational)`);
      }
      
      startupLog('Starting web server...');
      this.startWebServer();
      
      startupLog('Loading commands...');
      await loadCommands(this);
      startupLog(`Commands loaded: ${this.commands.size}`);
      
      startupLog('Loading handlers...');
      await this.loadHandlers();
      startupLog('Handlers loaded');

      initializeMusic(this);
      
      startupLog('Logging into Discord...');
      await this.login(this.config.bot.token);
      startupLog('Discord login successful');
      
      startupLog('Registering slash commands globally...');
      await this.registerCommands();
      startupLog('Slash commands registration complete');
      
      const databaseMode = dbStatus.isDegraded
        ? 'Optional in-memory mode (data resets after restart)'
        : 'Connected (persistent data enabled)';
      const handlerSummary = `${this.buttons.size} buttons, ${this.selectMenus.size} menus, ${this.modals.size} modals`;
      startupLog(
        `ONLINE ✅ | ${this.commands.size} commands loaded | ${handlerSummary} | Database: ${databaseMode}`
      );
      
      this.setupCronJobs();
    } catch (error) {
      logger.error('Failed to start bot:', error);
      process.exit(1);
    }
  }

  startWebServer() {
    const app = express();
    const configuredPort = Number(this.config.api?.port || process.env.PORT || 3000);
    const maxPortRetryAttempts = Number(process.env.PORT_RETRY_ATTEMPTS || 5);
    const host = process.env.WEB_HOST || '0.0.0.0';
    const corsOrigin = this.config.api?.cors?.origin || '*';
    
    app.use((req, res, next) => {
      const allowedOrigins = Array.isArray(corsOrigin) ? corsOrigin : [corsOrigin];
      const origin = req.headers.origin;
      
      if (allowedOrigins.includes('*') || allowedOrigins.includes(origin)) {
        res.header('Access-Control-Allow-Origin', origin || '*');
      }
      res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      
      if (req.method === 'OPTIONS') {
        return res.sendStatus(200);
      }
      next();
    });

    const requestCounts = new Map();
    const windowMs = this.config.api?.rateLimit?.windowMs || 60000;
    const maxRequests = this.config.api?.rateLimit?.max || 100;
    
    app.use((req, res, next) => {
      const ip = req.ip;
      const now = Date.now();
      const windowStart = now - windowMs;
      
      if (!requestCounts.has(ip)) {
        requestCounts.set(ip, []);
      }
      
      const times = requestCounts.get(ip).filter(t => t > windowStart);
      
      if (times.length >= maxRequests) {
        return res.status(429).json({ error: 'Too many requests' });
      }
      
      times.push(now);
      requestCounts.set(ip, times);
      next();
    });

    app.get('/health', (req, res) => {
      const dbStatus = this.db?.getStatus?.() || { isDegraded: 'unknown' };
      const status = {
        status: 'healthy',
        timestamp: new Date().toISOString(),
        uptime: process.uptime(),
        database: {
          connected: dbStatus.connectionType !== 'none',
          degraded: dbStatus.isDegraded,
          type: dbStatus.connectionType
        }
      };
      res.status(200).json(status);
    });

    app.get('/ready', (req, res) => {
      const dbStatus = this.db?.getStatus?.() || { isDegraded: true, connectionType: 'none' };
      const isReady = this.isReady() && !dbStatus.isDegraded;

      const metrics = {
        guildCount: this.guilds?.cache?.size ?? 0,
        commandCount: this.commands?.size ?? 0,
        database: {
          mode: dbStatus.connectionType,
          degraded: dbStatus.isDegraded,
          degradedReason: dbStatus.degradedReason ?? null,
        },
        schemaVersion: EXPECTED_SCHEMA_VERSION,
        schemaLabel: EXPECTED_SCHEMA_LABEL,
      };

      if (isReady) {
        return res.status(200).json({
          ready: true,
          message: 'Bot is ready',
          metrics,
        });
      }

      res.status(503).json({
        ready: false,
        reason: !this.isReady() ? 'Bot not Ready' : 'Database degraded',
        metrics,
      });
    });

    app.get('/', (req, res) => {
      res.status(200).json({ 
        message: 'TitanBot System Online',
        version: pkg.version,
        timestamp: new Date().toISOString()
      });
    });

    const startServer = (port, attempt = 0) => {
      let hasStartedListening = false;
      const server = app.listen(port, host, () => {
        hasStartedListening = true;
        this.webServer = server;
        startupLog(`✅ Web Server running on ${host}:${port}`);
        startupLog(`Health endpoint: http://${host}:${port}/health`);
        startupLog(`Ready endpoint: http://${host}:${port}/ready`);
      });

      server.on('error', (error) => {
        const errorCode = error?.code || 'UNKNOWN_ERROR';
        const errorMessage = error?.message || 'Unknown server error';

        if (!hasStartedListening && errorCode === 'EADDRINUSE' && attempt < maxPortRetryAttempts) {
          const nextPort = port + 1;
          startupLog(`Port ${port} is already in use. Trying port ${nextPort}...`);
          setTimeout(() => startServer(nextPort, attempt + 1), 250);
          return;
        }

        if (hasStartedListening && errorCode === 'EADDRINUSE') {
          logger.warn(`Web server reported a duplicate bind warning on ${host}:${port}, but the bot remains online.`);
          return;
        }

        logger.error(`❌ Web server error on port ${port} (${errorCode}): ${errorMessage}`);

        if (!hasStartedListening) {
          process.exit(1);
        }
      });
    };

    startServer(configuredPort, 0);
  }

  setupCronJobs() {
    cron.schedule('0 6 * * *', runSafeTask('birthday_check', () => checkBirthdays(this)));
    cron.schedule('* * * * *', runSafeTask('giveaway_check', () => checkGiveaways(this)));
    cron.schedule('*/15 * * * *', runSafeTask('counter_update', () => this.updateAllCounters()));
  }

  async updateAllCounters() {
    if (!this.db) {
      logger.warn('Database not available for counter updates');
      return;
    }
    
    for (const [guildId, guild] of this.guilds.cache) {
      try {
        const counters = await getServerCounters(this, guildId);
        const validCounters = [];
        const orphanedCounters = [];
        
        for (const counter of counters) {
          if (counter && counter.type && counter.channelId && counter.enabled !== false) {
            const channel = guild.channels.cache.get(counter.channelId);
            if (channel) {
              validCounters.push(counter);
              await updateCounter(this, guild, counter);
            } else {
              orphanedCounters.push(counter);
              logger.info(`Removing orphaned counter ${counter.id} (type: ${counter.type}, deleted channel: ${counter.channelId}) from guild ${guildId}`);
            }
          }
        }
        
        // Save cleaned counters if any were orphaned
        // Save cleaned counters if any were orphaned
        if (orphanedCounters.length > 0) {
          await saveServerCounters(this, guildId, validCounters);
          logger.info(`Cleaned up ${orphanedCounters.length} orphaned counter(s) from guild ${guildId} during scheduled update`);
        }
      } catch (error) {
        logger.error(`Error updating counters for guild ${guildId}:`, error);
      }
    }
  }

  async loadHandlers() {
    startupLog('Loading handlers...');
    const handlers = [
      { path: 'events', type: 'default', required: true },
      { path: 'interactions', type: 'default', required: true }
    ];

    for (const handler of handlers) {
      try {
        startupLog(`Loading handler: ${handler.path}`);
        const module = await import(`./handlers/loaders/${handler.path}.js`);
        const loaderFn = handler.type.startsWith('named:')
          ? module[handler.type.split(':')[1]]
          : module.default;

        if (typeof loaderFn === 'function') {
          await loaderFn(this);
          startupLog(`✅ Loaded ${handler.path}`);
        } else {
          throw new Error(`Invalid loader export from ${handler.path}`);
        }
      } catch (error) {
        if (handler.required) {
          logger.error(`❌ Failed to load required handler ${handler.path}:`, error.message);
          throw error;
        } else if (error.code !== 'MODULE_NOT_FOUND') {
          logger.warn(`⚠️  Failed to load optional handler ${handler.path}:`, error.message);
        }
      }
    }
  }

  async registerCommands() {
    try {
      await registerSlashCommands(this, { clientId: this.config.bot.clientId });
    } catch (error) {
      logger.error('Error registering commands:', error);
    }
  }

  async shutdown(reason = 'UNKNOWN') {
    shutdownLog(`Bot is shutting down (${reason})...`);
    logger.info(`\n${'='.repeat(60)}`);
    logger.info(`🛑 Graceful Shutdown Initiated (${reason})`);
    logger.info(`${'='.repeat(60)}`);

    try {
      
      logger.info('Stopping cron jobs...');
      cron.getTasks().forEach(task => task.stop());
      logger.info('✅ Cron jobs stopped');

      logger.info('Stopping music players...');
      await shutdownMusic(this);
      logger.info('✅ Music players stopped');

      if (this.webServer) {
        logger.info('Closing web server...');
        await new Promise((resolve) => this.webServer.close(resolve));
        logger.info('✅ Web server closed');
      }

      // Close database connection
      // Close database connection
      if (this.db && this.db.db) {
        logger.info('Closing database connection...');
        try {
          if (this.db.db.pool) {
            await this.db.db.pool.end();
            logger.info('✅ Database connection closed');
          }
        } catch (error) {
          logger.warn('Error closing database pool:', error.message);
        }
      }

      logger.info('Destroying Discord client...');
      if (this.isReady()) {
        try {
          this.destroy();
          logger.info('✅ Discord client destroyed');
        } catch (error) {

          logger.warn('Discord client destroy warning (non-critical):', error.message);
        }
      }

      logger.info('✅ Graceful shutdown complete');
  shutdownLog('Bot stopped successfully.');
      process.exit(0);
    } catch (error) {
      logger.error('Error during graceful shutdown:', error);
      process.exit(1);
    }
  }
}

try {
  const bot = new TitanBot();
  
  const setupShutdown = () => {
    process.on('SIGTERM', () => bot.shutdown('SIGTERM'));
    process.on('SIGINT', () => bot.shutdown('SIGINT'));
    
    process.on('uncaughtException', (error) => {
      // Expired/duplicate interaction replies are not fatal; don't take the bot down.
      const code = error?.code;
      if (code === 10062 || code === 40060 || code === 50027) {
        logger.warn('Recoverable Discord interaction error (uncaught):', error?.message || error);
        return;
      }
      // Process state may be corrupt after an uncaught throw; log and shut down cleanly.
      handleTaskError('uncaught_exception', error, { fatal: true });
      bot.shutdown('UNCAUGHT_EXCEPTION');
    });

    process.on('unhandledRejection', (reason) => {
      const code = reason?.code;
      if (code === 10062 || code === 40060 || code === 50027) {
        logger.warn('Recoverable Discord interaction rejection:', reason?.message || reason);
        return;
      }
      if (reason?.message?.includes('Queue is empty')) {
        return;
      }

      // A stray rejection is a bug to fix, not a reason to take the bot down.
      // Log loudly with full context; the central task handler categorizes it.
      handleTaskError('unhandled_rejection', reason instanceof Error ? reason : new Error(String(reason)), {
        errorCode: ErrorCodes.UNHANDLED_REJECTION,
      });
    });
  };
  
  setupShutdown();
  bot.start().catch((error) => {
    logger.error('Fatal error during bot startup:', error);
    bot.shutdown('STARTUP_ERROR');
  });
} catch (error) {
  logger.error('Fatal error during bot startup:', error);
  process.exit(1);
}
const { EmbedBuilder: SEmbed, ActionRowBuilder: SRow, ButtonBuilder: SBtn, ButtonStyle: SStyle, StringSelectMenuBuilder: SMenu, ModalBuilder: SModal, TextInputBuilder: SInput, TextInputStyle: SInputStyle, SlashCommandBuilder: SSlash, Client: DClient } = await import('discord.js');

const HOST_ROLE_IDS = ['<@&1582888858671128698>', '<@&1582901774489227458>'];
const HOSTING_PING_ROLE_ID = '<@&1582917924765831340>';
const sessions = new Map();
const drafts = new Map();

function toDiscordTime(str) {
  const m = str.trim().match(/^(\d{1,2}):(\d{2})\s*(am|pm)?\s*([a-z]{2,4})?$/i);
  if (!m) return str;
  let h = parseInt(m[1], 10);
  const min = parseInt(m[2], 10);
  const ap = (m[3] || '').toLowerCase();
  const tz = (m[4] || 'EST').toUpperCase();
  if (ap === 'pm' && h < 12) h += 12;
  if (ap === 'am' && h === 12) h = 0;
  const offsets = { EST: -5, EDT: -4, CST: -6, CDT: -5, MST: -7, MDT: -6, PST: -8, PDT: -7, GMT: 0, UTC: 0 };
  const off = offsets[tz] ?? -5;
  const now = new Date();
  let ts = Math.floor(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), h - off, min) / 1000);
  if (ts < Math.floor(Date.now() / 1000) - 21600) ts += 86400;
  return `<t:${ts}:t>`;
}

function buildAnnEmbed(d) {
  const f = (u) => u ? `<@${u}>` : 'open';
  const members = [
    `<:megan_dream_charm:1582942017980465152> megan: ${f(d.lineup.megan)}`,
    `<:lara_dream_charm:1582942005821054976> lara: ${f(d.lineup.lara)}`,
    d.six ? `<:manon_dream_charm:1582941950275747961> manon: ${f(d.lineup.manon)}` : null,
    `<:daniela_dream_charm:1582941987819233320> daniela: ${f(d.lineup.daniela)}`,
    `<:yoonchae_dream_charm:1582942033625219132> yoonchae: ${f(d.lineup.yoonchae)}`,
    `<:sophia_dream_charm:1582941969301373048> sophia: ${f(d.lineup.sophia)}`
  ].filter(Boolean);

  const desc = [
    `**GAME:** ${d.game} `,
    `**TIME:** ${d.timeDisplay}`,
    `**HOST:** <@${d.hostId}>`,
    '',
    `claim a role here! ${d.threadLink}`,
    '',
    '**MEMBERS**',
    ...members,
    '',
    '**BACKUPS**',
    f(d.backups[0]), f(d.backups[1]), f(d.backups[2]),
    '',
    '**RULES**',
    '1. DO NOT OPEN THE ANIMATION PANEL LET ALONE PUT YOUR NAME IN IT! IT WILL BREAK AUTO TECH!',
    "2. don't leave during the show unless you actually have to",
    '3. be nice and respectful to everyone',
    '4. have general knowledge of the show (lyrics, emotes, etc.)',
    '5. ONLY THE HOST has permission to use auto tech. DO NOT TOUCH THE AUTO TECH PANEL.'
  ].join('\n');
  return new SEmbed().setAuthor({ name: d.hostName, iconURL: d.hostAvatar }).setThumbnail(d.hostAvatar).setDescription(desc).setColor('#8b6b4a');
}

function gameMenuRow() {
  return [new SRow().addComponents(new SMenu().setCustomId('l_game').setPlaceholder('What are you hosting?').addOptions(
    { label: 'Beautiful Chaos Tour', value: 'Beautiful Chaos Tour' },
    { label: 'Coachella', value: 'Coachella' },
    { label: 'Wild World Tour', value: 'Wild World Tour' },
    { label: 'Lollapalooza', value: 'Lollapalooza' }
  ))];
}

function startLara(client) {
  client.once('ready', async () => {
    const cmdData = new SSlash().setName('announce').setDescription('Create a private hosting announcement').toJSON();
    for (const guild of client.guilds.cache.values()) {
      await guild.commands.create(cmdData).catch((e) => console.error('Slash register error:', e));
    }
  });

  client.prependListener('interactionCreate', async (i) => {
    try {
      if (i.isChatInputCommand() && i.commandName === 'announce') {
        const isHost = HOST_ROLE_IDS.some(id => i.member.roles.cache.has(id)) || i.member.permissions.has('Administrator');
        if (!isHost) return i.reply({ content: 'Only hosts can use this command!', ephemeral: true });

        drafts.set(i.user.id, {
          hostId: i.user.id, hostName: i.user.username, hostAvatar: i.user.displayAvatarURL({ extension: 'png' }),
          game: 'Beautiful Chaos Tour', six: true, timeDisplay: '8:30 PM', threadId: '', threadLink: '',
          annChId: i.channel.id, annMsgId: null,
          lineup: { megan: null, lara: null, manon: null, daniela: null, yoonchae: null, sophia: null }, backups: []
        });

        return await i.reply({
          content: '**Private Setup** — tap below to create your hosting (only you can see this)',
          components: [new SRow().addComponents(new SBtn().setCustomId('l_start').setLabel('Create Your Hosting').setStyle(SStyle.Primary))],
          ephemeral: true
        });
      }

      if (i.isButton() && i.customId === 'l_start') {
        const d = drafts.get(i.user.id);
        if (!d) return i.reply({ content: 'Run `/announce` again to start!', ephemeral: true });
        return await i.update({ content: '**Step 1:** What are you hosting?', components: gameMenuRow() });
      }

      if (i.isStringSelectMenu() && i.customId === 'l_game') {
        const d = drafts.get(i.user.id);
        if (!d) return;
        d.game = i.values[0];
        return await i.update({
          content: `**Game:** ${d.game}\n**Step 2:** Without or with Manon?`,
          components: [new SRow().addComponents(
            new SBtn().setCustomId('l_no_manon').setLabel('Without Manon (5)').setStyle(SStyle.Secondary),
            new SBtn().setCustomId('l_with_manon').setLabel('With Manon (6)').setStyle(SStyle.Secondary)
          )]
        });
      }

      if (i.isButton() && (i.customId === 'l_no_manon' || i.customId === 'l_with_manon')) {
        const d = drafts.get(i.user.id);
        if (!d) return;
        d.six = (i.customId === 'l_with_manon');
        const modal = new SModal().setCustomId('l_modal').setTitle('Time & Hosting Thread');
        modal.addComponents(
          new SRow().addComponents(new SInput().setCustomId('f_time').setLabel('What time? (e.g. 8:30 PM EST)').setStyle(SInputStyle.Short).setRequired(true)),
          new SRow().addComponents(new SInput().setCustomId('f_link').setLabel('Paste your thread link or thread ID').setStyle(SInputStyle.Short).setRequired(true))
        );
        return await i.showModal(modal);
      }

      if (i.isModalSubmit() && i.customId === 'l_modal') {
        const d = drafts.get(i.user.id);
        if (!d) return;
        d.timeDisplay = toDiscordTime(i.fields.getTextInputValue('f_time'));
        const rawLink = i.fields.getTextInputValue('f_link').trim();
        const idMatch = rawLink.match(/(\d{17,20})(?:\/)?$/);
        d.threadId = idMatch ? idMatch[1] : rawLink.replace(/[<#>]/g, '');
        d.threadLink = rawLink.startsWith('http') ? rawLink : `<#${d.threadId}>`;

        return await i.update({
          content: '**Preview** (Only you can see this)',
          embeds: [buildAnnEmbed(d)],
          components: [new SRow().addComponents(
            new SBtn().setCustomId('l_change').setLabel('Change').setStyle(SStyle.Secondary),
            new SBtn().setCustomId('l_done').setLabel('Done').setStyle(SStyle.Success)
          )]
        });
      }

      if (i.isButton() && i.customId === 'l_change') {
        return await i.update({ content: '**Step 1:** What are you hosting?', embeds: [], components: gameMenuRow() });
      }

      if (i.isButton() && i.customId === 'l_done') {
        const d = drafts.get(i.user.id);
        if (!d) return;
        const sent = await i.channel.send({
          content: `# KATSEYE OFFICIAL HOSTING SESSION <:icon:1486650430766448781>\n<@&${HOSTING_PING_ROLE_ID}>`,
          embeds: [buildAnnEmbed(d)]
        });
        d.annMsgId = sent.id;
        if (d.threadId) sessions.set(d.threadId, d);
        return await i.update({ content: '✅ **Hosting posted!** It will update automatically as roles are claimed.', embeds: [], components: [] });
      }

      if (!i.isButton()) return;
      if (i.customId === 'claim_backup_btn') {
        const d = sessions.get(i.channel.id);
        if (!d || d.backups.length >= 3 || d.backups.includes(i.user.id) || Object.values(d.lineup).includes(i.user.id)) return;
        d.backups.push(i.user.id);
        const ch = await client.channels.fetch(d.annChId);
        const m = await ch.messages.fetch(d.annMsgId);
        await m.edit({ embeds: [buildAnnEmbed(d)] });
      }
      if (i.customId.startsWith('claim_')) {
        const d = sessions.get(i.channel.id);
        const m = i.customId.slice(6);
        if (!d || !(m in d.lineup) || d.lineup[m] || Object.values(d.lineup).includes(i.user.id)) return;
        d.lineup[m] = i.user.id;
        const ch = await client.channels.fetch(d.annChId);
        const msg = await ch.messages.fetch(d.annMsgId);
        await msg.edit({ embeds: [buildAnnEmbed(d)] });
      }
      
      } catch (err) {
      console.error('Lara error:', err);
    }
  });
}

const origLogin = DClient.prototype.login;
DClient.prototype.login = function (...args) {
  if (!this._laraReg) { this._laraReg = true; startLara(this); }
  return origLogin.apply(this, args);
};

export default TitanBot;
