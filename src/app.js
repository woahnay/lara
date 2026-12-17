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
const { EmbedBuilder: SEmbed, ActionRowBuilder: SRow, ButtonBuilder: SBtn, ButtonStyle: SStyle, ModalBuilder: SModal, TextInputBuilder: SInput, TextInputStyle: SInputStyle, Client: DClient } = await import('discord.js');

const HOST_ROLE_IDS = ['<@&1582888858671128698>', '<@&1582901774489227458>'];
const HOSTING_PING_ROLE_ID = '<@&1582917924765831340>';
const sessions = new Map();
const drafts = new Map();

function getSession(id) {
  if (!sessions.has(id)) {
    sessions.set(id, {
      hostId: null, hostName: null, hostAvatar: null, game: 'Beautiful Chaos Tour', time: '8:30 PM',
      threadId: id, annChId: null, annMsgId: null, lineupMsgId: null, backupMsgId: null, locked: true,
      lineup: { megan: null, lara: null, daniela: null, yoonchae: null, sophia: null, manon: null }, backups: []
    });
  }
  return sessions.get(id);
}

function buildAnnEmbed(d) {
  const f = (u) => u ? `<@${u}>` : 'open';
  const desc = [
    `**GAME:** ${d.game} `,
    `**TIME:** ${d.time}`,
    `**HOST:** <@${d.hostId}>`,
    '',
    `claim a role here! <#${d.threadId}>`,
    '',
    '**MEMBERS**',
    `<:megan_dream_charm:1582942017980465152> megan: ${f(d.lineup.megan)}`,
    `<:lara_dream_charm:1582942005821054976> lara: ${f(d.lineup.lara)}`,
    `<:daniela_dream_charm:1582941987819233320> daniela: ${f(d.lineup.daniela)}`,
    `<:yoonchae_dream_charm:1582942033625219132> yoonchae: ${f(d.lineup.yoonchae)}`,
    `<:sophia_dream_charm:1582941969301373048> sophia: ${f(d.lineup.sophia)}`,
    '',
    '**BACKUPS**',
    f(d.backups[0]), f(d.backups[1]), f(d.backups[2]), f(d.backups[3]), f(d.backups[4]),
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

function buildRows(d) {
  const b = (n, k) => new SBtn().setCustomId('s_' + k).setLabel(d.lineup[k] ? n + ' ✓' : n).setStyle(SStyle.Secondary).setDisabled(d.locked || !!d.lineup[k]);
  return [
    new SRow().addComponents(b('Megan', 'megan'), b('Lara', 'lara'), b('Daniela', 'daniela')),
    new SRow().addComponents(b('Yoonchae', 'yoonchae'), b('Sophia', 'sophia'))
  ];
}

function buildBackup(d) {
  const full = d.backups.length >= 5;
  return [new SRow().addComponents(new SBtn().setCustomId('s_backup').setLabel(full ? 'BACKUP FULL (5/5)' : `BACKUP (${d.backups.length}/5)`).setStyle(SStyle.Secondary).setDisabled(d.locked || full))];
}

function previewControls(posted) {
  return [new SRow().addComponents(
    new SBtn().setCustomId('s_edit_modal').setLabel('Edit Details').setStyle(SStyle.Secondary),
    new SBtn().setCustomId('s_send_ann').setLabel(posted ? 'Update Live Post' : 'Send Announcement').setStyle(SStyle.Success)
  )];
}

async function updateAnn(client, d) {
  if (!d.annChId || !d.annMsgId) return;
  try {
    const ch = await client.channels.fetch(d.annChId);
    const msg = await ch.messages.fetch(d.annMsgId);
    await msg.edit({ embeds: [buildAnnEmbed(d)] });
  } catch (e) {}
}

async function setLock(ch, d, lock) {
  d.locked = lock;
  if (ch.isThread()) try { await ch.setLocked(lock); } catch (e) {}
  if (d.lineupMsgId) try { const m = await ch.messages.fetch(d.lineupMsgId); await m.edit({ components: buildRows(d) }); } catch (e) {}
  if (d.backupMsgId) try { const b = await ch.messages.fetch(d.backupMsgId); await b.edit({ components: buildBackup(d) }); } catch (e) {}
}

function startSystem(client) {
  client.on('messageCreate', async (msg) => {
    if (msg.author.bot || !msg.guild) return;
    const cmd = msg.content.trim().split(' ')[0].toLowerCase();
    if (!['!announce', '!startlineup', '!startbackup', '!open', '!close'].includes(cmd)) return;
    if (!HOST_ROLE_IDS.some(id => msg.member.roles.cache.has(id)) && !msg.member.permissions.has('Administrator')) return;
    await msg.delete().catch(() => {});

    if (cmd === '!announce') {
      const p = msg.content.slice(9).trim().split('|').map(s => s.trim());
      const tid = (p[0] || '').replace(/[<#>]/g, '') || msg.channel.id;
      const d = getSession(tid);
      Object.assign(d, { hostId: msg.author.id, hostName: msg.author.username, hostAvatar: msg.author.displayAvatarURL({ extension: 'png' }), game: p[1] || d.game, time: p[2] || d.time, threadId: tid, annChId: msg.channel.id });
      drafts.set(msg.author.id, tid);
      const sent = await msg.channel.send({ content: `<@${msg.author.id}>`, embeds: [new SEmbed().setDescription('**Private Setup Ready** — tap below to preview & edit (only visible to you)')], components: [new SRow().addComponents(new SBtn().setCustomId('s_open_preview').setLabel('Open Private Preview').setStyle(SStyle.Primary))] });
      setTimeout(() => sent.delete().catch(() => {}), 30000);
      return;
    }

    const d = getSession(msg.channel.id);
    if (!d.hostId) Object.assign(d, { hostId: msg.author.id, hostName: msg.author.username, hostAvatar: msg.author.displayAvatarURL({ extension: 'png' }) });
    if (cmd === '!open') return setLock(msg.channel, d, false);
    if (cmd === '!close') return setLock(msg.channel, d, true);
    if (cmd === '!startlineup') {
      d.lineup = { megan: null, lara: null, daniela: null, yoonchae: null, sophia: null };
      const sent = await msg.channel.send({ embeds: [new SEmbed().setTitle('CLAIM YOUR ROLE BELOW').setDescription('click a button below to claim a member! each button can only be clicked once, so choose wisely').setImage('YOUR_LINEUP_IMAGE_URL').setColor('#2b2d31')], components: buildRows(d) });
      d.lineupMsgId = sent.id;
      return setLock(msg.channel, d, true);
    }
    if (cmd === '!startbackup') {
      d.backups = [];
      const sent = await msg.channel.send({ embeds: [new SEmbed().setTitle('CLAIM BACKUPS HERE').setDescription("didn't get a role in the member claiming? try for a backup spot!").setImage('YOUR_BACKUP_IMAGE_URL').setColor('#2b2d31')], components: buildBackup(d) });
      d.backupMsgId = sent.id;
      return setLock(msg.channel, d, true);
    }
  });

  client.on('messageReactionAdd', async (r, u) => {
    if (!u.bot && sessions.get(r.message.channel.id)?.locked) try { await r.users.remove(u.id); } catch (e) {}
  });

  client.on('interactionCreate', async (i) => {
    if (i.isModalSubmit() && i.customId === 's_modal_save') {
      const oldTid = drafts.get(i.user.id) || i.channel.id;
      const newTid = i.fields.getTextInputValue('f_thread').replace(/[<#>]/g, '').trim() || oldTid;
      const d = getSession(newTid);
      const old = sessions.get(oldTid);
      if (old && oldTid !== newTid) Object.assign(d, old, { threadId: newTid });
      d.game = i.fields.getTextInputValue('f_game').trim() || d.game;
      d.time = i.fields.getTextInputValue('f_time').trim() || d.time;
      d.threadId = newTid;
      drafts.set(i.user.id, newTid);
      await updateAnn(client, d);
      return i.update({ content: '**Private Preview** (Only you can see this)', embeds: [buildAnnEmbed(d)], components: previewControls(!!d.annMsgId) });
    }

    if (!i.isButton() || !i.customId.startsWith('s_')) return;

    if (i.customId === 's_open_preview') {
      const tid = drafts.get(i.user.id) || i.channel.id;
      const d = getSession(tid);
      if (i.user.id !== d.hostId) return i.reply({ content: 'Only the host who started this can preview it!', ephemeral: true });
      await i.message.delete().catch(() => {});
      return i.reply({ content: '**Private Preview** (Only you can see this)', embeds: [buildAnnEmbed(d)], components: previewControls(!!d.annMsgId), ephemeral: true });
    }

    if (i.customId === 's_edit_modal') {
      const d = getSession(drafts.get(i.user.id) || i.channel.id);
      const modal = new SModal().setCustomId('s_modal_save').setTitle('Edit Hosting Announcement');
      modal.addComponents(
        new SRow().addComponents(new SInput().setCustomId('f_game').setLabel('Game Name').setStyle(SInputStyle.Short).setValue(d.game)),
        new SRow().addComponents(new SInput().setCustomId('f_time').setLabel('Time').setStyle(SInputStyle.Short).setValue(d.time)),
        new SRow().addComponents(new SInput().setCustomId('f_thread').setLabel('Thread Channel ID (for claim link)').setStyle(SInputStyle.Short).setValue(d.threadId))
      );
      return i.showModal(modal);
    }

    if (i.customId === 's_send_ann') {
      const d = getSession(drafts.get(i.user.id) || i.channel.id);
      if (d.annMsgId) {
        await updateAnn(client, d);
        return i.update({ content: '✅ **Live announcement updated!**', embeds: [buildAnnEmbed(d)], components: previewControls(true) });
      }
      const sent = await i.channel.send({ content: `# KATSEYE OFFICIAL HOSTING SESSION <:icon:1486650430766448781>\n<@&${HOSTING_PING_ROLE_ID}>`, embeds: [buildAnnEmbed(d)] });
      d.annChId = i.channel.id;
      d.annMsgId = sent.id;
      return i.update({ content: '✅ **Announcement posted!** You can still click **Edit Details** here anytime to update it privately.', embeds: [buildAnnEmbed(d)], components: previewControls(true) });
    }

    const d = getSession(i.channel.id);
    if (d.locked) return i.reply({ content: 'claiming is currently closed!', ephemeral: true });
    if (i.customId === 's_backup') {
      if (d.backups.length >= 5) return i.reply({ content: 'backups are full!', ephemeral: true });
      if (d.backups.includes(i.user.id) || Object.values(d.lineup).includes(i.user.id)) return i.reply({ content: 'you already claimed a spot!', ephemeral: true });
      await i.reply({ content: 'your claim is processing', ephemeral: true });
      d.backups.push(i.user.id);
      await i.message.edit({ components: buildBackup(d) });
return updateAnn(client, d);
}
const m = i.customId.slice(2);
if (!(m in d.lineup)) return;
if (Object.values(d.lineup).includes(i.user.id)) return i.reply({ content: 'you already claimed a member!', ephemeral: true });
if (d.lineup[m]) return i.reply({ content: 'this member is already claimed!', ephemeral: true });
d.lineup[m] = i.user.id;
await i.reply({ content: 'your claim is processing', ephemeral: true });
await i.message.edit({ components: buildRows(d) });
return updateAnn(client, d);
});
}
const origLogin = DClient.prototype.login;
DClient.prototype.login = function (...args) {
if (!this._sesReg) { this._sesReg = true; startSystem(this); }
return origLogin.apply(this, args);
};

export default TitanBot;
