
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  Browsers
} from '@whiskeysockets/baileys';

import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import pino from 'pino';
import fs from 'node:fs';
import path from 'node:path';

// ======================================================
// ZOHO WHATSAPP OTP MONITOR
// TEXT + HTML + MULTIPART + MIME DECODER
// ======================================================

const CONFIG_FILE = './zoho.json';
const logger = pino({ level: 'silent' });

let config;
let sock;
let waConnected = false;
let imapStarted = false;
let stopping = false;
let reconnectingWA = false;

let imapState = {};

let configSaveQueue = Promise.resolve();
let stateSaveQueue = Promise.resolve();

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// ======================================================
// LOG
// ======================================================

function log(message) {
  console.log(
    `[${new Date().toLocaleTimeString('id-ID')}] ${message}`
  );
}

// ======================================================
// CONFIG
// ======================================================

function loadConfig() {
  if (!fs.existsSync(CONFIG_FILE)) {
    throw new Error('File zoho.json tidak ditemukan!');
  }

  config = JSON.parse(
    fs.readFileSync(CONFIG_FILE, 'utf8')
  );

  if (!config.whatsapp) {
    throw new Error('Konfigurasi whatsapp tidak ditemukan.');
  }

  if (!Array.isArray(config.accounts) || !config.accounts.length) {
    throw new Error('Belum ada akun Zoho.');
  }

  const max = Number(
    config.settings?.max_accounts || 10
  );

  config.accounts = config.accounts
    .filter(account =>
      account.email &&
      account.app_password &&
      account.name
    )
    .slice(0, max);

  if (!config.accounts.length) {
    throw new Error('Tidak ada akun Zoho yang valid.');
  }

  fs.mkdirSync(
    config.whatsapp.data_dir || './data',
    { recursive: true }
  );

  fs.mkdirSync(
    config.whatsapp.session_dir || './session',
    { recursive: true }
  );
}

async function saveConfig() {
  configSaveQueue = configSaveQueue.then(async () => {
    const temp = `${CONFIG_FILE}.tmp`;

    await fs.promises.writeFile(
      temp,
      JSON.stringify(config, null, 2)
    );

    await fs.promises.rename(temp, CONFIG_FILE);
  });

  return configSaveQueue;
}

// ======================================================
// IMAP STATE
// ======================================================

function getStateFile() {
  const dir = config.whatsapp.data_dir || './data';

  fs.mkdirSync(dir, { recursive: true });

  return path.join(dir, 'imap-state.json');
}

function loadImapState() {
  const file = getStateFile();

  try {
    if (fs.existsSync(file)) {
      imapState = JSON.parse(
        fs.readFileSync(file, 'utf8')
      );
    }
  } catch {
    imapState = {};
  }
}

async function saveImapState() {
  stateSaveQueue = stateSaveQueue.then(async () => {
    const file = getStateFile();
    const temp = `${file}.tmp`;

    await fs.promises.writeFile(
      temp,
      JSON.stringify(imapState, null, 2)
    );

    await fs.promises.rename(temp, file);
  });

  return stateSaveQueue;
}

// ======================================================
// ZOHO SERVER
// ======================================================

function getImapHost(email) {
  const domain = email.split('@')[1]?.toLowerCase();

  const servers = {
    'zohomail.com': 'imap.zoho.com',
    'zohomail.eu': 'imap.zoho.eu',
    'zohomail.in': 'imap.zoho.in',
    'zohomail.sg': 'imap.zoho.sg',
    'zohomailcloud.ca': 'imap.zohocloud.ca',
    'zohomail.com.au': 'imap.zoho.com.au',
    'zohomail.jp': 'imap.zoho.jp',
    'zohomail.com.cn': 'imap.zoho.com.cn'
  };

  return servers[domain] || `imap.${domain}`;
}

// ======================================================
// WHATSAPP IDENTITY
// ======================================================

function cleanIdentity(value) {
  if (!value) return '';

  return String(value)
    .trim()
    .toLowerCase()
    .replace(/:\d+@/, '@');
}

function identityDigits(value) {
  if (!value) return '';

  const text = String(value);

  if (text.includes('@lid')) return '';

  return text
    .split('@')[0]
    .split(':')[0]
    .replace(/\D/g, '');
}

function getOwnerList() {
  const owners = config.whatsapp.owner || [];

  return Array.isArray(owners)
    ? owners
    : [owners];
}

function isOwner(message) {
  const owners = getOwnerList();

  const candidates = [
    message.key?.participant,
    message.key?.participantAlt,
    message.key?.remoteJid,
    message.key?.remoteJidAlt,
    message.participant,
    message.participantAlt
  ].filter(Boolean);

  for (const candidate of candidates) {
    const current = cleanIdentity(candidate);
    const currentDigits = identityDigits(candidate);

    for (const owner of owners) {
      const expected = cleanIdentity(owner);
      const expectedDigits = identityDigits(owner);

      if (current && current === expected) {
        return true;
      }

      if (
        currentDigits &&
        expectedDigits &&
        currentDigits === expectedDigits
      ) {
        return true;
      }
    }
  }

  return false;
}

function getMessageText(message) {
  const m = message.message || {};

  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.buttonsResponseMessage?.selectedButtonId ||
    m.listResponseMessage?.singleSelectReply?.selectedRowId ||
    m.templateButtonReplyMessage?.selectedId ||
    m.interactiveResponseMessage?.nativeFlowResponseMessage?.paramsJson ||
    ''
  ).trim();
}

async function reply(jid, text) {
  if (!sock || !waConnected || !jid) return;

  await sock.sendMessage(jid, { text });
}

// ======================================================
// WHATSAPP COMMANDS
// ======================================================

async function handleCommand(message) {
  const jid = message.key?.remoteJid;

  if (!jid || jid === 'status@broadcast') return;

  const text = getMessageText(message);

  if (!text.startsWith('.')) return;

  const command = text.split(/\s+/)[0].toLowerCase();
  const owner = isOwner(message);
  const isGroup = jid.endsWith('@g.us');

  if (command === '.help') {
    return reply(
      jid,
      [
        '╭───〔 ZOHO MONITOR 〕',
        '│ .help',
        '│ .status',
        '│ .whoami',
        '│ .setgroup',
        '│ .groupinfo',
        '│ .accounts',
        '│ .reconnect',
        '╰────────────────'
      ].join('\n')
    );
  }

  if (command === '.whoami') {
    const sender =
      message.key?.participant ||
      message.key?.remoteJid ||
      'Tidak diketahui';

    const alternate =
      message.key?.participantAlt ||
      message.key?.remoteJidAlt ||
      '-';

    return reply(
      jid,
      `IDENTITAS WHATSAPP\n\nPN/JID: ${sender}\nAlternatif: ${alternate}`
    );
  }

  if (!owner) return;

  if (command === '.setgroup') {
    if (!isGroup) {
      return reply(
        jid,
        'Perintah .setgroup harus dikirim di dalam grup tujuan.'
      );
    }

    config.whatsapp.group_id = jid;

    await saveConfig();

    return reply(
      jid,
      `Grup notifikasi berhasil disimpan.\n\nGroup ID:\n${jid}`
    );
  }

  if (command === '.groupinfo') {
    return reply(
      jid,
      `GROUP NOTIFIKASI\n\n${config.whatsapp.group_id || 'Belum diatur'}`
    );
  }

  if (command === '.accounts') {
    const list = config.accounts.map((account, index) =>
      `${index + 1}. ${account.name}\n   ${account.email}`
    );

    return reply(
      jid,
      `DAFTAR AKUN ZOHO\n\n${list.join('\n\n')}`
    );
  }

  if (command === '.status') {
    return reply(
      jid,
      [
        '╭───〔 STATUS MONITOR 〕',
        `│ WhatsApp: ${waConnected ? 'Terhubung' : 'Terputus'}`,
        `│ IMAP: ${imapStarted ? 'Aktif' : 'Belum aktif'}`,
        `│ Akun: ${config.accounts.length}`,
        `│ Grup: ${config.whatsapp.group_id || 'Belum diatur'}`,
        '│ Parser: MAILPARSER',
        '│ Format: TEXT + HTML + MIME',
        '│ Priority: Notification',
        '│            Sent',
        '│            INBOX',
        '│            Spam',
        '╰────────────────'
      ].join('\n')
    );
  }

  if (command === '.reconnect') {
    await reply(
      jid,
      'Memulai ulang koneksi WhatsApp...'
    );

    reconnectingWA = true;

    try {
      await sock?.end(
        new Error('Reconnect diminta owner.')
      );
    } catch {}

    return;
  }
}

// ======================================================
// WHATSAPP CONNECTION
// ======================================================

async function startWhatsApp() {
  const sessionDir =
    config.whatsapp.session_dir || './session';

  const { state, saveCreds } =
    await useMultiFileAuthState(sessionDir);

  sock = makeWASocket({
    auth: state,
    logger,
    browser: Browsers.ubuntu('Chrome'),
    printQRInTerminal: false,
    markOnlineOnConnect: true,
    syncFullHistory: false,
    connectTimeoutMs: 60000,
    defaultQueryTimeoutMs: 60000,
    retryRequestDelayMs: 250,
    generateHighQualityLinkPreview: false
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('messages.upsert', async ({ messages }) => {
    for (const message of messages) {
      try {
        await handleCommand(message);
      } catch (error) {
        log(`Kesalahan command: ${error.message}`);
      }
    }
  });

  sock.ev.on('connection.update', async update => {
    const { connection, lastDisconnect } = update;

    if (connection === 'open') {
      waConnected = true;
      reconnectingWA = false;

      log('WhatsApp berhasil terhubung.');

      if (!imapStarted) {
        imapStarted = true;

        startAllImapMonitors().catch(error => {
          log(`Kesalahan monitor IMAP: ${error.message}`);
        });
      }
    }

    if (connection === 'close') {
      waConnected = false;

      const statusCode =
        lastDisconnect?.error?.output?.statusCode;

      log(
        `WhatsApp terputus. Status: ${statusCode || 'unknown'}`
      );

      if (
        statusCode === DisconnectReason.loggedOut ||
        stopping
      ) {
        log('Session WhatsApp logout. Perlu pairing ulang.');
        return;
      }

      if (!stopping) {
        log('Mencoba menghubungkan ulang WhatsApp...');

        await sleep(5000);

        if (!stopping) {
          startWhatsApp().catch(error => {
            log(`Gagal reconnect WhatsApp: ${error.message}`);
          });
        }
      }
    }
  });

  // PAIRING CODE ONLY
  if (!state.creds.registered) {
    const number = String(
      config.whatsapp.number || ''
    ).replace(/\D/g, '');

    if (!number) {
      throw new Error(
        'Isi whatsapp.number di zoho.json dengan nomor internasional tanpa tanda +.'
      );
    }

    await sleep(2500);

    try {
      const code = await sock.requestPairingCode(number);

      console.log('\n');
      console.log('====================================');
      console.log('       WHATSAPP PAIRING CODE');
      console.log('====================================');
      console.log(`       ${code}`);
      console.log('====================================');
      console.log('Masukkan kode tersebut di WhatsApp.');
      console.log('\n');
    } catch (error) {
      log(`Gagal membuat pairing code: ${error.message}`);
    }
  }
}

// ======================================================
// HTML CLEANER
// ======================================================

function decodeHtmlEntities(text) {
  const named = {
    nbsp: ' ',
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    ndash: '-',
    mdash: '-',
    rsquo: "'",
    lsquo: "'",
    rdquo: '"',
    ldquo: '"',
    hellip: '...'
  };

  return String(text || '').replace(
    /&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);/gi,
    (match, entity) => {
      if (entity[0] === '#') {
        const hex = entity[1]?.toLowerCase() === 'x';
        const number = hex
          ? parseInt(entity.slice(2), 16)
          : parseInt(entity.slice(1), 10);

        try {
          return Number.isFinite(number)
            ? String.fromCodePoint(number)
            : match;
        } catch {
          return match;
        }
      }

      return named[entity.toLowerCase()] ?? match;
    }
  );
}

function cleanHtml(html) {
  let text = String(html || '');

  text = text.replace(
    /<(script|style|head|title)[\s\S]*?<\/\1>/gi,
    ' '
  );

  text = text.replace(/<!--[\s\S]*?-->/g, ' ');

  text = text.replace(
    /<(br|\/p|\/div|\/tr|\/td|\/th|\/li|\/h[1-6])\b[^>]*>/gi,
    '\n'
  );

  text = text.replace(/<[^>]+>/g, ' ');

  text = decodeHtmlEntities(text);

  return text
    .replace(/\r/g, '\n')
    .replace(/[\t ]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();
}

// ======================================================
// RAW EMAIL READER
// ======================================================

async function readRawEmail(stream, maxBytes = 5 * 1024 * 1024) {
  const chunks = [];
  let total = 0;

  for await (const chunk of stream) {
    const buffer = Buffer.from(chunk);

    total += buffer.length;

    if (total > maxBytes) {
      throw new Error(
        `Ukuran email melebihi batas ${maxBytes} byte.`
      );
    }

    chunks.push(buffer);
  }

  return Buffer.concat(chunks);
}

// ======================================================
// FULL MIME EMAIL PARSER
// ======================================================

async function getMessageBody(client, uid) {
  try {
    // Download keseluruhan email mentah.
    // Jangan hanya mengambil satu MIME part.
    const downloaded = await client.download(
      uid,
      undefined,
      { uid: true }
    );

    const rawEmail = await readRawEmail(
      downloaded.content
    );

    // Mailparser menangani:
    // - text/plain
    // - text/html
    // - multipart/alternative
    // - multipart/mixed
    // - Base64
    // - Quoted-printable
    // - Charset
    // - Encoded headers
    const parsed = await simpleParser(rawEmail, {
      skipHtmlToText: false,
      skipTextToHtml: false,
      skipImageLinks: true
    });

    const contents = [];

    if (parsed.text) {
      contents.push(parsed.text);
    }

    if (parsed.html) {
      const html = typeof parsed.html === 'string'
        ? parsed.html
        : parsed.html.toString('utf8');

      contents.push(cleanHtml(html));
    }

    // Hindari mengandalkan hanya text/plain.
    // Jika HTML tidak menghasilkan text biasa,
    // hasil konversi HTML tetap dimasukkan.
    const combined = contents
      .filter(Boolean)
      .join('\n');

    return combined.trim();

  } catch (error) {
    log(
      `[MIME] Gagal membaca UID ${uid}: ${error.message}`
    );

    return '';
  }
}

// ======================================================
// OTP EXTRACTOR
// ======================================================

function normalizeEmailText(text) {
  return String(text || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\u00A0/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractOtp(text) {
  const content = normalizeEmailText(text);

  if (!content) return null;

  // Prioritaskan kode yang dekat dengan kata kunci OTP.
  const keywordPatterns = [
    /(?:confirmation code|verification code|verify code|security code|authentication code|login code|access code|one[- ]time password|one[- ]time code|passcode|otp|kode verifikasi|kode konfirmasi|kode otp)[^\d]{0,150}(\d(?:[\s-]?\d){3,7})/i,

    /(?:enter|input|gunakan|masukkan|use)[^\d]{0,100}(\d(?:[\s-]?\d){3,7})/i,

    /(?:code|kode)[^\d]{0,80}(\d(?:[\s-]?\d){3,7})/i
  ];

  for (const pattern of keywordPatterns) {
    const match = content.match(pattern);

    if (match?.[1]) {
      const code = match[1].replace(/\D/g, '');

      if (code.length >= 4 && code.length <= 8) {
        return code;
      }
    }
  }

  // Fallback: kode enam digit yang berdiri sendiri.
  const sixDigit = content.match(
    /(?:^|\D)(\d{6})(?=\D|$)/
  );

  if (sixDigit) {
    return sixDigit[1];
  }

  return null;
}

// ======================================================
// FOLDER PRIORITY
// ======================================================

function findPriorityFolder(folders, type) {
  const specialMap = {
    notification: null,
    sent: '\\sent',
    inbox: '\\inbox',
    spam: '\\junk'
  };

  const special = specialMap[type];

  if (special) {
    const bySpecialUse = folders.find(folder =>
      String(folder.specialUse || '').toLowerCase() === special
    );

    if (bySpecialUse) return bySpecialUse.path;
  }

  const patterns = {
    notification: [
      'notification',
      'notifications'
    ],
    sent: [
      'sent',
      'sent items',
      'sent mail'
    ],
    inbox: [
      'inbox'
    ],
    spam: [
      'spam',
      'junk',
      'junk e-mail',
      'bulk mail'
    ]
  };

  const found = folders.find(folder => {
    const lower = String(folder.path || '').toLowerCase();

    return patterns[type].some(name =>
      lower === name ||
      lower.endsWith(`.${name}`) ||
      lower.endsWith(`/${name}`)
    );
  });

  return found?.path || null;
}

async function getPriorityFolders(client) {
  const folders = await client.list();

  const types = [
    ['Notification', 'notification'],
    ['Sent', 'sent'],
    ['INBOX', 'inbox'],
    ['Spam', 'spam']
  ];

  const result = [];

  for (const [name, type] of types) {
    const folder = findPriorityFolder(folders, type);

    if (folder) {
      result.push({
        name,
        path: folder
      });
    }
  }

  return result;
}

// ======================================================
// WHATSAPP NOTIFICATION
// ======================================================

async function sendOtpNotification(account, folder, message, otp) {
  const group = config.whatsapp.group_id;

  if (!group) {
    log(
      `[${account.name}] Grup belum diatur. Ketik .setgroup di grup tujuan.`
    );

    return false;
  }

  const from = message.envelope?.from?.[0];

  const sender = from
    ? `${from.name ? `${from.name} ` : ''}<${from.address || 'unknown'}>`
    : 'Tidak diketahui';

  const subject =
    message.envelope?.subject || '(Tanpa subjek)';

  const date = message.envelope?.date
    ? new Date(message.envelope.date).toLocaleString('id-ID')
    : new Date().toLocaleString('id-ID');

  const text = [
    '╭───〔 ZOHO OTP 〕',
    `│ Akun: ${account.name}`,
    `│ Folder: ${folder}`,
    `│ Dari: ${sender}`,
    `│ Subjek: ${subject}`,
    `│ Waktu: ${date}`,
    '├────────────────',
    `│ KODE: ${otp || 'Tidak ditemukan'}`,
    '╰────────────────'
  ].join('\n');

  try {
    if (!waConnected || !sock) return false;

    await sock.sendMessage(group, { text });

    return true;
  } catch (error) {
    log(
      `[${account.name}] Gagal mengirim WhatsApp: ${error.message}`
    );

    return false;
  }
}

// ======================================================
// SCAN FOLDER
// ======================================================

function getStateKey(account, folder) {
  return `${account.email.toLowerCase()}::${folder}`;
}

async function scanFolder(client, account, folder) {
  try {
    const mailbox = await client.mailboxOpen(folder.path);

    const uidNext = Number(mailbox.uidNext || 1);
    const key = getStateKey(account, folder.path);

    let lastUid = Number(imapState[key] || 0);

    if (
      lastUid === 0 &&
      config.settings?.initial_scan === false
    ) {
      imapState[key] = Math.max(0, uidNext - 1);

      await saveImapState();

      return;
    }

    const startUid = lastUid + 1;
    const lastExistingUid = uidNext - 1;

    if (startUid > lastExistingUid) return;

    const messages = await client.fetchAll(
      `${startUid}:${lastExistingUid}`,
      {
        uid: true,
        envelope: true
      },
      {
        uid: true
      }
    );

    messages.sort((a, b) => a.uid - b.uid);

    for (const message of messages) {
      if (!message.uid || message.uid <= lastUid) continue;

      let body = '';

      try {
        body = await getMessageBody(
          client,
          message.uid
        );
      } catch (error) {
        log(
          `[${account.name}] Gagal membaca UID ${message.uid}: ${error.message}`
        );
      }

      const otp = extractOtp(body);

      const sent = await sendOtpNotification(
        account,
        folder.name,
        message,
        otp
      );

      if (!sent) break;

      imapState[key] = message.uid;
      lastUid = message.uid;

      await saveImapState();

      log(
        `[${account.name}] UID ${message.uid} terkirim dari ${folder.name}.`
      );

      if (!otp) {
        log(
          `[${account.name}] Isi email terbaca, tetapi kode tidak ditemukan.`
        );
      }
    }
  } catch (error) {
    log(
      `[${account.name}] Folder ${folder.name}: ${error.message}`
    );
  }
}

// ======================================================
// IMAP MONITOR
// ======================================================

async function monitorAccount(account) {
  const host = getImapHost(account.email);
  const port = Number(config.settings?.imap_port || 993);

  const reconnectDelay = Number(
    config.settings?.reconnect_delay || 5000
  );

  while (!stopping) {
    let client;

    try {
      log(`[${account.name}] Menghubungkan ke ${host}...`);

      client = new ImapFlow({
        host,
        port,
        secure: config.settings?.imap_secure !== false,

        auth: {
          user: account.email,
          pass: account.app_password
        },

        logger: false,
        socketTimeout: 0,
        connectionTimeout: 30000,
        greetingTimeout: 15000,
        disableAutoIdle: false
      });

      await client.connect();

      log(`[${account.name}] IMAP terhubung.`);

      const folders = await getPriorityFolders(client);

      if (!folders.length) {
        throw new Error(
          'Folder Notification, Sent, INBOX, dan Spam tidak ditemukan.'
        );
      }

      log(
        `[${account.name}] Prioritas: ${folders.map(f => f.name).join(' -> ')}`
      );

      const missing = [
        'Notification',
        'Sent',
        'INBOX',
        'Spam'
      ].filter(name =>
        !folders.some(folder => folder.name === name)
      );

      if (missing.length) {
        log(
          `[${account.name}] Folder tidak ditemukan: ${missing.join(', ')}`
        );
      }

      while (!stopping && client.usable) {
        if (!waConnected) {
          await sleep(1000);
          continue;
        }

        for (const folder of folders) {
          if (stopping || !client.usable) break;

          await scanFolder(client, account, folder);
        }

        await sleep(1000);
      }

    } catch (error) {
      log(
        `[${account.name}] IMAP error: ${error.message}`
      );

    } finally {
      if (client) {
        try {
          await client.logout();
        } catch {}
      }
    }

    if (!stopping) {
      log(
        `[${account.name}] Mencoba menghubungkan ulang IMAP...`
      );

      await sleep(reconnectDelay);
    }
  }
}

// ======================================================
// START ALL IMAP
// ======================================================

async function startAllImapMonitors() {
  if (!waConnected) {
    log(
      'Menunggu WhatsApp terhubung sebelum memulai IMAP...'
    );

    return;
  }

  log('Memulai semua monitor IMAP...');

  await Promise.all(
    config.accounts.map(account =>
      monitorAccount(account).catch(error => {
        log(
          `[${account.name}] Monitor berhenti: ${error.message}`
        );
      })
    )
  );
}

// ======================================================
// STARTUP
// ======================================================

async function main() {
  console.clear();

  console.log(`
╔══════════════════════════════════════════╗
║          ZOHO WHATSAPP MONITOR            ║
║                OTP SYSTEM                 ║
║                                          ║
║  TEXT + HTML + MULTIPART + MIME           ║
║                                          ║
║  1. Notification                         ║
║  2. Sent                                 ║
║  3. INBOX                                ║
║  4. Spam                                 ║
╚══════════════════════════════════════════╝
`);

  loadConfig();
  loadImapState();

  log(`Akun Zoho: ${config.accounts.length}`);
  log('Parser email: Mailparser');
  log('Menyiapkan koneksi WhatsApp...');

  await startWhatsApp();
}

// ======================================================
// PROCESS HANDLERS
// ======================================================

process.on('uncaughtException', error => {
  log(`Uncaught Exception: ${error.message}`);
});

process.on('unhandledRejection', error => {
  log(
    `Unhandled Rejection: ${error?.message || error}`
  );
});

process.on('SIGINT', () => {
  stopping = true;
  log('Menghentikan monitor...');
  process.exit(0);
});

process.on('SIGTERM', () => {
  stopping = true;
  log('Menghentikan monitor...');
  process.exit(0);
});

main().catch(error => {
  console.error('Startup gagal:', error);
  process.exit(1);
});
