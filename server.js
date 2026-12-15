import 'dotenv/config';
import express from 'express';
import mongoose from 'mongoose';
import multer from 'multer';
import { PDFDocument, rgb, StandardFonts } from 'pdf-lib';
import QRCode from 'qrcode';
import TelegramBot from 'node-telegram-bot-api';
import helmet from 'helmet';
import cors from 'cors';
import morgan from 'morgan';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const port = process.env.PORT || 5001;
const api = `/api/${process.env.API_VERSION || 'v1'}`;
const databaseName = 'mydata';

app.use(helmet({ crossOriginResourcePolicy: false, contentSecurityPolicy: false }));
app.use(cors({ origin: true, credentials: true }));
app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(morgan('dev'));
app.use((req, _res, next) => {
  if (process.env.VERCEL) {
    const requestUrl = new URL(req.url, 'http://vercel.local');
    const originalPath = requestUrl.searchParams.get('__vercel_path');
    if (originalPath !== null) {
      requestUrl.searchParams.delete('__vercel_path');
      const restoredPath = originalPath.startsWith('/') ? originalPath : `/${originalPath}`;
      req.url = `${restoredPath}${requestUrl.search}`;
    }
  }
  next();
});
app.use(express.static('public'));

app.use('/api', async (_req, _res, next) => {
  try {
    await ensureDatabase();
    next();
  } catch (error) {
    next(error);
  }
});

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => cb(null, file.mimetype === 'application/pdf'),
});

const userSchema = new mongoose.Schema({
  chatId: { type: String, unique: true, required: true },
  fullName: { type: String, required: true },
  phone: { type: String, default: '' },
  username: { type: String },
  registeredAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
}, { versionKey: false });

const reportSchema = new mongoose.Schema({
  reportId: { type: String, unique: true, required: true, uppercase: true, trim: true },
  customerName: { type: String, required: true, trim: true },
  analysisType: { type: String, default: 'Tahlil natijasi', trim: true },
  orderNumber: { type: String, default: '', trim: true },
  protocolCode: { type: String, default: '', trim: true },
  status: { type: String, enum: ['tayyor', 'jarayonda', 'bekor'], default: 'tayyor' },
  resultDate: { type: Date, default: Date.now },
  pdfFileId: { type: mongoose.Schema.Types.ObjectId, default: null },
  originalName: { type: String, default: '' },
  telegramChatId: { type: String, default: '' },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
}, { versionKey: false });

const botConversationSchema = new mongoose.Schema({
  chatId: { type: String, unique: true, required: true },
  step: { type: String, default: '' },
  fullName: { type: String, default: '' },
  customerName: { type: String, default: '' },
  reportId: { type: String, default: '' },
  resultDate: { type: String, default: '' },
  fileName: { type: String, default: '' },
  pdfFileId: { type: mongoose.Schema.Types.ObjectId, default: null },
  updatedAt: { type: Date, default: Date.now },
}, { versionKey: false });

const User = mongoose.model('User', userSchema);
const Report = mongoose.model('Report', reportSchema);
const BotConversation = mongoose.model('BotConversation', botConversationSchema);
let bucket;

async function ensureUsernameIndex() {
  const indexes = await User.collection.indexes();
  const usernameIndexes = indexes.filter(index => index.key?.username === 1);
  const correctIndex = usernameIndexes.find(index =>
    index.unique === true
    && index.partialFilterExpression?.username?.$type === 'string'
    && index.partialFilterExpression?.username?.$gt === '',
  );

  if (!correctIndex) {
    for (const index of usernameIndexes) {
      try {
        await User.collection.dropIndex(index.name);
      } catch (error) {
        if (error.code !== 27 && error.codeName !== 'IndexNotFound') throw error;
      }
    }

    const migration = await User.collection.updateMany(
      { username: { $in: ['', null] } },
      { $unset: { username: '' } },
    );
    if (migration.modifiedCount) {
      console.log(`MongoDB migration: ${migration.modifiedCount} bo‘sh username maydoni olib tashlandi`);
    }

    await User.collection.createIndex(
      { username: 1 },
      {
        name: 'username_1',
        unique: true,
        partialFilterExpression: { username: { $type: 'string', $gt: '' } },
      },
    );
    console.log('MongoDB: username uchun bo‘sh qiymatlarni chetlab o‘tuvchi unique indeks tayyor');
    return;
  }

  const migration = await User.collection.updateMany(
    { username: { $in: ['', null] } },
    { $unset: { username: '' } },
  );
  if (migration.modifiedCount) {
    console.log(`MongoDB migration: ${migration.modifiedCount} bo‘sh username maydoni olib tashlandi`);
  }
}

function telegramFullName(from) {
  return [from?.first_name, from?.last_name].filter(Boolean).join(' ').trim() || 'Telegram foydalanuvchisi';
}

async function saveTelegramUser(msg, { fullName, phone }) {
  const telegramId = msg.from?.id ?? msg.chat?.id;
  if (telegramId === undefined || telegramId === null) {
    throw new Error('Telegram xabarida foydalanuvchi ID topilmadi');
  }

  const chatId = String(telegramId);
  const username = typeof msg.from?.username === 'string' ? msg.from.username.trim().replace(/^@/, '') : '';
  const update = {
    $set: {
      chatId,
      fullName: String(fullName || telegramFullName(msg.from)).trim(),
      phone: String(phone || '').trim(),
      updatedAt: new Date(),
    },
    $setOnInsert: { registeredAt: new Date() },
  };
  if (username) update.$set.username = username;
  else update.$unset = { username: '' };

  try {
    return await User.findOneAndUpdate({ chatId }, update, {
      upsert: true,
      new: true,
      setDefaultsOnInsert: true,
      runValidators: true,
    });
  } catch (error) {
    if (error.code !== 11000) throw error;

    // A concurrent upsert for this Telegram ID may have inserted first.
    let retryError;
    try {
      const existing = await User.findOneAndUpdate({ chatId }, update, {
        new: true,
        runValidators: true,
      });
      if (existing) return existing;
    } catch (updateError) {
      retryError = updateError;
      if (updateError.code !== 11000) throw updateError;
    }

    // A different account may already own this username. Keep registration,
    // but do not save a duplicate username.
    const usernameConflict = [error, retryError].some(candidate => candidate && (
      candidate.keyPattern?.username || candidate.message?.includes('username_1')
    ));
    if (username && usernameConflict) {
      const { username: _username, ...userFields } = update.$set;
      const withoutUsername = {
        $set: userFields,
        $setOnInsert: update.$setOnInsert,
        $unset: { username: '' },
      };
      try {
        return await User.findOneAndUpdate({ chatId }, withoutUsername, {
          upsert: true,
          new: true,
          setDefaultsOnInsert: true,
          runValidators: true,
        });
      } catch (fallbackError) {
        if (fallbackError.code !== 11000) throw fallbackError;
        const existing = await User.findOneAndUpdate({ chatId }, withoutUsername, {
          new: true,
          runValidators: true,
        });
        if (existing) return existing;
        throw fallbackError;
      }
    }
    throw retryError || error;
  }
}

function publicBaseUrl(req) {
  if (process.env.VERCEL) {
    const deploymentUrl = process.env.VERCEL_PROJECT_PRODUCTION_URL
      || process.env.PUBLIC_BASE_URL
      || process.env.VERCEL_URL;
    if (deploymentUrl) {
      return (/^https?:\/\//i.test(deploymentUrl) ? deploymentUrl : `https://${deploymentUrl}`).replace(/\/$/, '');
    }
  }
  return (process.env.PUBLIC_BASE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
}

function vercelProductionUrl() {
  const configuredUrl = process.env.VERCEL_PROJECT_PRODUCTION_URL
    || process.env.PUBLIC_BASE_URL
    || process.env.VERCEL_URL;
  if (!configuredUrl) return '';
  return /^https?:\/\//i.test(configuredUrl) ? configuredUrl.replace(/\/$/, '') : `https://${configuredUrl}`;
}

function normalizeReportId(value) {
  return String(value || '').trim().replace(/\s+/g, '').toUpperCase();
}

async function embedReportQr(pdfBytes, reportUrl) {
  const pdf = await PDFDocument.load(pdfBytes);
  const qrDataUrl = await QRCode.toDataURL(reportUrl, {
    width: 280,
    margin: 1,
    errorCorrectionLevel: 'M',
  });
  const qrImage = await pdf.embedPng(qrDataUrl);
  const firstPage = pdf.getPage(0);
  const size = firstPage.getSize();
  const qrSize = Math.min(48, size.width * 0.09, size.height * 0.09);
  const qrX = size.width - qrSize - 18;
  const qrY = size.height - qrSize - 18;

  firstPage.drawRectangle({
    x: qrX - 5,
    y: qrY - 5,
    width: qrSize + 10,
    height: qrSize + 10,
    color: rgb(1, 1, 1),
  });
  firstPage.drawImage(qrImage, {
    x: qrX,
    y: qrY,
    width: qrSize,
    height: qrSize,
  });
  return pdf.save();
}

async function storePdf(buffer) {
  if (!bucket) throw new Error('MongoDB GridFS faol emas');
  return new Promise((resolve, reject) => {
    const stream = bucket.openUploadStream(`report-${Date.now()}-${Math.random().toString(16).slice(2)}.pdf`, { contentType: 'application/pdf' });
    stream.on('error', reject);
    stream.on('finish', () => resolve(stream.id));
    stream.end(buffer);
  });
}

async function readPdf(fileId) {
  if (!bucket || !fileId) throw new Error('PDF topilmadi');
  return new Promise((resolve, reject) => {
    const chunks = [];
    bucket.openDownloadStream(new mongoose.Types.ObjectId(fileId.toString())).on('data', chunk => chunks.push(chunk)).on('error', reject).on('end', () => resolve(Buffer.concat(chunks)));
  });
}

async function createDemoPdf(reportUrl) {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([595, 842]);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const regular = await pdf.embedFont(StandardFonts.Helvetica);
  page.drawRectangle({ x: 0, y: 0, width: 595, height: 842, color: rgb(1, 1, 1) });
  page.drawRectangle({ x: 0, y: 790, width: 595, height: 52, color: rgb(0.10, 0.30, 0.18) });
  page.drawText('AGROKIMYO', { x: 40, y: 812, size: 20, font: bold, color: rgb(1, 1, 1) });
  page.drawText('SINOV BAYONNOMASI', { x: 40, y: 730, size: 18, font: bold, color: rgb(0.10, 0.30, 0.18) });
  page.drawText('Jorayey Abduqayum Abdulvohid o\u2018gli', { x: 40, y: 690, size: 14, font: bold, color: rgb(0.1, 0.1, 0.1) });
  page.drawText('Buyurtma raqami: #31885', { x: 40, y: 660, size: 11, font: regular });
  page.drawText('Protokol kodi: 1796974731724', { x: 40, y: 638, size: 11, font: regular });
  page.drawText('Hujjat raqami: SW26112026-4807-9979-9981', { x: 40, y: 616, size: 11, font: bold });
  page.drawText('Namuna turi: Tuproq namunasini tahlil qilish', { x: 40, y: 576, size: 12, font: regular });
  const rows = [
    ['Ko\u2018rsatkich', 'Natija', 'Birlik'],
    ['pH', '7.12', '—'],
    ['Azot', '42', 'mg/kg'],
    ['Fosfor', '31', 'mg/kg'],
    ['Kaliy', '189', 'mg/kg'],
  ];
  let y = 530;
  rows.forEach((row, index) => {
    page.drawRectangle({ x: 40, y: y - 8, width: 515, height: 34, color: index === 0 ? rgb(0.91, 0.95, 0.92) : rgb(1, 1, 1) });
    row.forEach((text, column) => page.drawText(text, { x: 52 + column * 170, y: y + 3, size: 10, font: index === 0 ? bold : regular }));
    y -= 34;
  });
  return pdf.save();
}

async function seedDemo(req) {
  if (!bucket) return;
  const reportId = 'SW26112026-4807-9979-9981';
  const existing = await Report.findOne({ reportId });
  if (existing) return;
  const reportUrl = `${publicBaseUrl(req)}/report/${encodeURIComponent(reportId)}`;
  const pdfBytes = await createDemoPdf(reportUrl);
  const qrPdfBytes = await embedReportQr(pdfBytes, reportUrl);
  const fileId = await storePdf(Buffer.from(qrPdfBytes));
  await Report.create({
    reportId,
    customerName: 'Jorayey Abduqayum Abdulvohid o‘gli',
    analysisType: 'Tuproq va o‘g‘itlar tahlili',
    orderNumber: '#31885',
    protocolCode: '1796974731724',
    status: 'tayyor',
    resultDate: new Date(),
    pdfFileId: fileId,
    originalName: 'SW26112026-4807-9979-9981.pdf',
  });
}

app.get(`${api}/health`, (_req, res) => res.json({ ok: true, mongo: mongoose.connection.readyState === 1 }));

app.get(`${api}/reports/:reportId`, async (req, res, next) => {
  try {
    const reportId = normalizeReportId(req.params.reportId);
    const report = await Report.findOne({ reportId }).lean();
    if (!report) return res.status(404).json({ message: 'Bu ID bo‘yicha hujjat topilmadi' });
    res.json({
      reportId: report.reportId,
      customerName: report.customerName,
      analysisType: report.analysisType,
      orderNumber: report.orderNumber,
      protocolCode: report.protocolCode,
      status: report.status,
      resultDate: report.resultDate,
      pdfUrl: `${api}/reports/${encodeURIComponent(report.reportId)}/pdf`,
    });
  } catch (error) { next(error); }
});

app.get(`${api}/reports/:reportId/pdf`, async (req, res, next) => {
  try {
    const reportId = normalizeReportId(req.params.reportId);
    const report = await Report.findOne({ reportId }).lean();
    if (!report || !report.pdfFileId) return res.status(404).send('PDF topilmadi');
    const pdf = await readPdf(report.pdfFileId);
    res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="${report.reportId}.pdf"`, 'Cache-Control': 'private, max-age=300' });
    res.send(pdf);
  } catch (error) { next(error); }
});

app.post(`${api}/admin/reports`, upload.single('pdf'), async (req, res, next) => {
  try {
    if (!req.headers['x-admin-key'] || req.headers['x-admin-key'] !== process.env.ADMIN_KEY) {
      return res.status(401).json({ message: 'Admin kaliti noto‘g‘ri' });
    }
    const reportId = normalizeReportId(req.body.reportId);
    const customerName = String(req.body.customerName || '').trim();
    if (!reportId || !customerName || !req.file) return res.status(400).json({ message: 'Hujjat kodi, mijoz ismi va PDF fayl kerak' });
    const reportUrl = `${publicBaseUrl(req)}/report/${encodeURIComponent(reportId)}`;
    const qrPdf = await embedReportQr(req.file.buffer, reportUrl);
    const fileId = await storePdf(Buffer.from(qrPdf));
    const data = {
      reportId,
      customerName,
      analysisType: req.body.analysisType || 'Tahlil natijasi',
      orderNumber: req.body.orderNumber || '',
      protocolCode: req.body.protocolCode || '',
      status: req.body.status || 'tayyor',
      resultDate: req.body.resultDate ? new Date(req.body.resultDate) : new Date(),
      pdfFileId: fileId,
      originalName: req.file.originalname,
      telegramChatId: req.body.telegramChatId || '',
      updatedAt: new Date(),
    };
    const report = await Report.findOneAndUpdate({ reportId }, data, { upsert: true, new: true, setDefaultsOnInsert: true });
    res.json({ ok: true, report, qrUrl: reportUrl });
  } catch (error) { next(error); }
});

app.get('/report/:reportId', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'report.html')));
app.get('/admin', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));

app.use((error, _req, res, _next) => {
  console.error(error);
  res.status(500).json({ message: error.message || 'Server xatosi' });
});

let databasePromise;

async function ensureDatabase() {
  if (mongoose.connection.readyState === 1 && bucket) return;
  if (!databasePromise) {
    databasePromise = (async () => {
      if (!process.env.MONGO_URI) {
        throw new Error('MONGO_URI .env sozlamasida ko‘rsatilmagan');
      }

      if (mongoose.connection.readyState !== 1) {
        await mongoose.connect(process.env.MONGO_URI, { dbName: databaseName });
      }

      const client = mongoose.connection.getClient();
      if (!client) {
        throw new Error('MongoDB ulanishi bajarildi, ammo faol MongoClient topilmadi');
      }

      const database = client.db(databaseName);
      if (!database || typeof database.collection !== 'function') {
        throw new Error(`MongoDB client.db('${databaseName}') haqiqiy database obyektini qaytarmadi`);
      }

      await ensureUsernameIndex();
      bucket = new mongoose.mongo.GridFSBucket(database, { bucketName: 'reports' });
      console.log(`MongoDB: ${databaseName} bazasiga ulandi, GridFSBucket tayyor`);
    })().catch(error => {
      databasePromise = undefined;
      throw error;
    });
  }
  await databasePromise;
}

async function start() {
  try {
    await ensureDatabase();
  } catch (error) {
    console.error('MongoDB ulanishi/database tanlash/GridFS yaratish xatosi:', error);
  }

  if (process.env.VERCEL && process.env.VERCEL_ENV === 'production' && process.env.BOT_TOKEN) {
    try {
      const baseUrl = vercelProductionUrl();
      if (!baseUrl || !baseUrl.startsWith('https://')) {
        throw new Error('Vercel uchun HTTPS PUBLIC_BASE_URL yoki VERCEL_PROJECT_PRODUCTION_URL sozlang');
      }
      const webhookOptions = process.env.TELEGRAM_WEBHOOK_SECRET
        ? { secret_token: process.env.TELEGRAM_WEBHOOK_SECRET }
        : {};
      await bot.setWebHook(`${baseUrl}/api/telegram-webhook`, webhookOptions);
      console.log(`Telegram webhook sozlandi: ${baseUrl}/api/telegram-webhook`);
    } catch (error) {
      console.error('Telegram webhook sozlash xatosi:', error);
    }
  } else if (process.env.VERCEL && process.env.VERCEL_ENV !== 'production') {
    console.log('Telegram webhook faqat Vercel Production muhitida sozlanadi');
  }

  if (!process.env.VERCEL) {
    app.listen(port, async () => {
      console.log(`AgroKimyo serveri: http://localhost:${port}`);
      if (mongoose.connection.readyState === 1) {
        await seedDemo({ protocol: 'http', get: () => `localhost:${port}` });
      }
    });
  }
}

const bot = new TelegramBot(process.env.BOT_TOKEN, { polling: !process.env.VERCEL });
const ADMIN_CHAT_IDS = new Set(
  (process.env.ADMIN_CHAT_IDS || '')
    .split(',')
    .map(id => id.trim())
    .filter(Boolean)
);

function isAdminUpdate(update) {
  const userId = update?.from?.id;
  const chat = update?.message?.chat || update?.chat;
  return Boolean(
    userId !== undefined &&
    chat?.type === 'private' &&
    ADMIN_CHAT_IDS.has(String(userId))
  );
}

const pendingTelegramTasks = new Set();

function trackTelegramTask(handler, eventName) {
  return (...args) => {
    if (!isAdminUpdate(args[0])) return Promise.resolve();
    const task = Promise.resolve().then(() => handler(...args));
    pendingTelegramTasks.add(task);
    task.catch(error => console.error(`Telegram ${eventName} handler xatosi:`, error))
      .finally(() => pendingTelegramTasks.delete(task));
    return task;
  };
}

app.post('/api/telegram-webhook', async (req, res) => {
  if (process.env.TELEGRAM_WEBHOOK_SECRET) {
    const suppliedSecret = req.headers['x-telegram-bot-api-secret-token'];
    if (suppliedSecret !== process.env.TELEGRAM_WEBHOOK_SECRET) return res.sendStatus(403);
  }
  try {
    bot.processUpdate(req.body);
    await Promise.allSettled([...pendingTelegramTasks]);
    return res.sendStatus(200);
  } catch (error) {
    console.error('Telegram webhook xatosi:', error);
    return res.sendStatus(500);
  }
});

if (process.env.BOT_TOKEN) {
  async function ensureMongo() {
    await ensureDatabase();
  }

  async function getBotConversation(chatId) {
    await ensureMongo();
    return BotConversation.findOne({ chatId }).lean();
  }

  async function setBotConversation(chatId, state) {
    await ensureMongo();
    const previous = await BotConversation.findOne({ chatId }).lean();
    let pdfFileId = state.pdfFileId || null;
    let newlyStoredFileId = null;

    if (state.pdfBuffer) {
      newlyStoredFileId = await storePdf(Buffer.from(state.pdfBuffer));
      pdfFileId = newlyStoredFileId;
    }

    const update = {
      $set: { chatId, step: state.step || '', updatedAt: new Date() },
      $unset: {},
    };
    if (state.fullName) update.$set.fullName = state.fullName;
    else update.$unset.fullName = '';
    if (state.customerName) update.$set.customerName = state.customerName;
    else update.$unset.customerName = '';
    if (state.reportId) update.$set.reportId = state.reportId;
    else update.$unset.reportId = '';
    if (state.resultDate) update.$set.resultDate = state.resultDate;
    else update.$unset.resultDate = '';
    if (state.fileName) update.$set.fileName = state.fileName;
    else update.$unset.fileName = '';
    if (pdfFileId) update.$set.pdfFileId = pdfFileId;
    else update.$unset.pdfFileId = '';
    if (!Object.keys(update.$unset).length) delete update.$unset;

    try {
      await BotConversation.findOneAndUpdate({ chatId }, update, {
        upsert: true,
        new: true,
        setDefaultsOnInsert: true,
      });
    } catch (error) {
      if (newlyStoredFileId) {
        try { await bucket.delete(newlyStoredFileId); } catch (cleanupError) {
          console.error('GridFS vaqtinchalik PDF tozalash xatosi:', cleanupError);
        }
      }
      throw error;
    }

    if (previous?.pdfFileId && previous.pdfFileId.toString() !== pdfFileId?.toString()) {
      try { await bucket.delete(new mongoose.Types.ObjectId(previous.pdfFileId.toString())); } catch (error) {
        console.error('Eski vaqtinchalik GridFS PDF tozalash xatosi:', error);
      }
    }
  }

  async function deleteBotConversation(chatId) {
    await ensureMongo();
    const conversation = await BotConversation.findOneAndDelete({ chatId }).lean();
    if (conversation?.pdfFileId && bucket) {
      try {
        await bucket.delete(new mongoose.Types.ObjectId(conversation.pdfFileId.toString()));
      } catch (error) {
        console.error('Vaqtinchalik GridFS PDF o‘chirish xatosi:', error);
      }
    }
  }

  async function reportTelegramError(context, chatId, error) {
    console.error(`Telegram ${context} xatosi:`, error);
    try {
      await bot.sendMessage(chatId, 'So‘rovni bajarishda xatolik yuz berdi. Iltimos, qayta urinib ko‘ring.');
    } catch (sendError) {
      console.error('Telegram xato xabarini yuborish xatosi:', sendError);
    }
  }

  bot.onText(/\/start/, trackTelegramTask(async msg => {
    const chatId = String(msg.chat.id);
    try {
      await ensureMongo();
      await saveTelegramUser(msg, {
        fullName: telegramFullName(msg.from),
        phone: '',
      });
      await sendRegisteredMenu(chatId);
    } catch (error) {
      await reportTelegramError('/start', chatId, error);
    }
  }, '/start'));

  bot.onText(/\/register/, trackTelegramTask(async msg => {
    const chatId = String(msg.chat.id);
    try {
      await ensureMongo();
      await saveTelegramUser(msg, {
        fullName: telegramFullName(msg.from),
        phone: '',
      });
      await sendRegisteredMenu(chatId);
    } catch (error) {
      await reportTelegramError('/register', chatId, error);
    }
  }, '/register'));

  bot.onText(/\/help/, trackTelegramTask(async msg => {
    await bot.sendMessage(String(msg.chat.id), 'PDF yuklang, hujjat kodini yuboring yoki “Mening hujjatlarim” tugmasi orqali saqlangan PDF’larni oling.', {
      reply_markup: { inline_keyboard: [[{ text: '📄 Yangi PDF yuklash', callback_data: 'upload_new' }], [{ text: '📚 Mening hujjatlarim', callback_data: 'my_reports' }]] },
    });
  }, '/help'));

  bot.on('contact', trackTelegramTask(async msg => {
    const chatId = String(msg.chat.id);
    try {
      const state = await getBotConversation(chatId);
      if (!state || state.step !== 'phone') return;
      await ensureMongo();
      await saveTelegramUser(msg, { fullName: state.fullName, phone: msg.contact.phone_number });
      await deleteBotConversation(chatId);
      await sendRegisteredMenu(chatId);
    } catch (error) {
      await reportTelegramError('telefon orqali ro‘yxatdan o‘tish', chatId, error);
    }
  }, 'contact'));

  bot.on('message', trackTelegramTask(async msg => {
    const chatId = String(msg.chat.id);
    if (!msg.text || msg.text.startsWith('/')) return;
    try {
      const state = await getBotConversation(chatId);
      if (!state) return;
      if (state.step === 'reportId' && state.pdfFileId) {
        const reportId = normalizeReportId(msg.text);
        if (!/^[-A-Z0-9]{6,50}$/.test(reportId)) {
          await bot.sendMessage(chatId, 'Hujjat kodi noto‘g‘ri formatda. Masalan: SW26112026-4807-9979-9981');
          return;
        }

        state.reportId = reportId;
        state.step = 'customerName';
        await setBotConversation(chatId, state);
        await bot.sendMessage(chatId, 'Mijozning hujjatdagi haqiqiy ism-familyasini kiriting:');
        return;
      }

      if (state.step === 'customerName' && state.pdfFileId) {
        const customerName = msg.text.trim();
        if (customerName.length < 2 || customerName.length > 150) {
          await bot.sendMessage(chatId, 'Ism-familya 2 dan 150 tagacha belgidan iborat bo‘lishi kerak.');
          return;
        }

        state.customerName = customerName;
        state.step = 'resultDate';
        await setBotConversation(chatId, state);
        await bot.sendMessage(chatId, 'Tahlil sanasini kiriting (DD.MM.YYYY), masalan: 15.12.2026');
        return;
      }

      if (state.step === 'resultDate' && state.pdfFileId) {
        const dateMatch = msg.text.trim().match(/^(\d{2})\.(\d{2})\.(\d{4})$/);
        if (!dateMatch) {
          await bot.sendMessage(chatId, 'Sana formati noto‘g‘ri. DD.MM.YYYY ko‘rinishida kiriting. Masalan: 15.12.2026');
          return;
        }

        const day = Number(dateMatch[1]);
        const month = Number(dateMatch[2]);
        const year = Number(dateMatch[3]);
        const resultDate = new Date(Date.UTC(year, month - 1, day));

        if (
          resultDate.getUTCFullYear() !== year ||
          resultDate.getUTCMonth() !== month - 1 ||
          resultDate.getUTCDate() !== day
        ) {
          await bot.sendMessage(chatId, 'Bunday sana mavjud emas. Sanani qayta kiriting.');
          return;
        }

        await ensureMongo();
        const user = await User.findOne({ chatId });
        if (!user) {
          await bot.sendMessage(chatId, 'Admin sessiyasi topilmadi. /start buyrug‘ini bosing.');
          await deleteBotConversation(chatId);
          return;
        }

        await bot.sendMessage(chatId, 'PDF QR-kod bilan tayyorlanmoqda…');
        const baseUrl = publicBaseUrl({ protocol: 'http', get: () => `localhost:${port}` });
        const reportUrl = `${baseUrl}/report/${encodeURIComponent(state.reportId)}`;
        const originalPdf = await readPdf(state.pdfFileId);
        const qrPdf = await embedReportQr(originalPdf, reportUrl);
        const fileId = await storePdf(Buffer.from(qrPdf));

        const previousReport = await Report.findOne({ reportId: state.reportId })
          .select('orderNumber')
          .lean();

        const orderNumber = previousReport?.orderNumber ||
          '#' + String(Math.floor(10000 + Math.random() * 90000));

        await Report.findOneAndUpdate({ reportId: state.reportId }, {
          reportId: state.reportId,
          customerName: state.customerName,
          analysisType: 'Tahlil natijasi',
          orderNumber,
          protocolCode: state.reportId,
          status: 'tayyor',
          resultDate,
          pdfFileId: fileId,
          originalName: state.fileName || `${state.reportId}.pdf`,
          telegramChatId: chatId,
          updatedAt: new Date(),
        }, { upsert: true, new: true, setDefaultsOnInsert: true });

        await bot.sendDocument(
          chatId,
          Buffer.from(qrPdf),
          { caption: `Tayyor! Hujjat kodi: ${state.reportId}\nMijoz: ${state.customerName}\nTahlil sanasi: ${state.resultDate}\nSahifa havolasi: ${reportUrl}` },
          { filename: `${state.reportId}-QR.pdf`, contentType: 'application/pdf' }
        );

        await deleteBotConversation(chatId);
        await sendRegisteredMenu(chatId);
        return;
      }
    } catch (error) {
      await reportTelegramError('xabarni qayta ishlash', chatId, error);
    }
  }, 'message'));

  bot.on('document', trackTelegramTask(async msg => {
    const chatId = String(msg.chat.id);
    await ensureMongo();
    const user = await User.findOne({ chatId });
    if (!user) {
      await bot.sendMessage(chatId, 'Admin sessiyasi topilmadi. /start buyrug‘ini bosing.');
      return;
    }
    if (!msg.document.file_name || !msg.document.file_name.toLowerCase().endsWith('.pdf')) {
      await bot.sendMessage(chatId, 'Faqat PDF fayl yuboring.');
      return;
    }
    const fileLink = await bot.getFileLink(msg.document.file_id);
    const pdfBuffer = await new Promise((resolve, reject) => {
      https.get(fileLink, response => {
        if (response.statusCode >= 400) return reject(new Error(`Telegram fayl xatosi: ${response.statusCode}`));
        const chunks = [];
        response.on('data', chunk => chunks.push(chunk));
        response.on('end', () => resolve(Buffer.concat(chunks)));
        response.on('error', reject);
      }).on('error', reject);
    });
    await setBotConversation(chatId, { step: 'reportId', pdfBuffer, fileName: msg.document.file_name });
    await bot.sendMessage(chatId, 'PDF qabul qilindi. Hujjat/kod raqamini yuboring, masalan:\nSW26112026-4807-9979-9981');
  }, 'document'));

  bot.on('polling_error', error => console.error('Telegram polling xatosi:', error.message));
  console.log('Telegram bot ishga tushirildi');

  function mainMenu(chatId) {
    return bot.sendMessage(chatId, 'AgroKimyo hujjatlar menyusi:', {
      reply_markup: {
        inline_keyboard: [
          [{ text: '📄 Yangi PDF yuklash', callback_data: 'upload_new' }],
          [{ text: '📚 Mening hujjatlarim', callback_data: 'my_reports' }],
        ],
      },
    });
  }

  async function sendRegisteredMenu(chatId) {
    await bot.sendMessage(chatId, 'Admin paneliga xush kelibsiz.', { reply_markup: { remove_keyboard: true } });
    await mainMenu(chatId);
  }

  async function sendMyReports(chatId) {
    await ensureMongo();
    const reports = await Report.find({ telegramChatId: chatId }).sort({ createdAt: -1 }).lean();
    const buttons = reports.flatMap(report => [[
      { text: `📄 ${report.reportId}`, callback_data: `report:${report.reportId}` },
      { text: '🗑 O‘chirish', callback_data: `del:${report.reportId}` },
    ]]);
    buttons.push([{ text: '🏠 Asosiy menyu', callback_data: 'main_menu' }]);
    await bot.sendMessage(chatId, `Mening hujjatlarim: ${reports.length} ta`, { reply_markup: { inline_keyboard: buttons } });
  }

  bot.on('callback_query', trackTelegramTask(async query => {
    const chatId = String(query.message.chat.id);
    await bot.answerCallbackQuery(query.id);

    if (query.data === 'main_menu') {
      await mainMenu(chatId);
      return;
    }

    if (query.data === 'upload_new') {
      await ensureMongo();
      const user = await User.findOne({ chatId }).lean();
      if (!user) {
        await bot.sendMessage(chatId, 'Admin sessiyasi topilmadi. /start buyrug‘ini bosing.');
        return;
      }
      await setBotConversation(chatId, { step: 'waitingPdf' });
      await bot.sendMessage(chatId, 'Yangi PDF hujjatni yuboring. Keyin bot hujjat kodini so‘raydi.', {
        reply_markup: { inline_keyboard: [[{ text: '🏠 Asosiy menyu', callback_data: 'main_menu' }]] },
      });
      return;
    }

    if (query.data === 'my_reports') {
      await sendMyReports(chatId);
      return;
    }

    if (query.data.startsWith('del:')) {
      const reportId = normalizeReportId(query.data.slice('del:'.length));
      if (!/^[-A-Z0-9]{6,50}$/.test(reportId)) {
        await bot.sendMessage(chatId, 'Hujjat kodi noto‘g‘ri formatda.');
        return;
      }
      await ensureMongo();
      const report = await Report.findOne({ reportId, telegramChatId: chatId }).lean();
      if (!report) {
        await bot.sendMessage(chatId, 'Bu hujjat sizga biriktirilmagan yoki topilmadi.');
        return;
      }
      await bot.sendMessage(chatId, `“${report.reportId}” hujjatini va uning PDF faylini o‘chirishni tasdiqlaysizmi?`, {
        reply_markup: {
          inline_keyboard: [[
            { text: '✅ Ha, o‘chirish', callback_data: `yesdel:${report.reportId}` },
            { text: 'Bekor qilish', callback_data: 'my_reports' },
          ]],
        },
      });
      return;
    }

    if (query.data.startsWith('yesdel:')) {
      const reportId = normalizeReportId(query.data.slice('yesdel:'.length));
      if (!/^[-A-Z0-9]{6,50}$/.test(reportId)) {
        await bot.sendMessage(chatId, 'Hujjat kodi noto‘g‘ri formatda.');
        return;
      }
      try {
        await ensureMongo();
        const report = await Report.findOneAndDelete({ reportId, telegramChatId: chatId }).lean();
        if (!report) {
          await bot.sendMessage(chatId, 'Bu hujjat sizga biriktirilmagan yoki allaqachon o‘chirilgan.');
          return;
        }

        let pdfCleanupFailed = false;
        if (report.pdfFileId && bucket) {
          try {
            await bucket.delete(new mongoose.Types.ObjectId(report.pdfFileId.toString()));
          } catch (error) {
            pdfCleanupFailed = true;
            console.error(`GridFS PDF o‘chirish xatosi (${report.reportId}):`, error);
          }
        }

        await bot.sendMessage(
          chatId,
          pdfCleanupFailed
            ? `“${report.reportId}” hujjati ro‘yxatdan o‘chirildi, ammo PDF faylni tozalashda xatolik yuz berdi.`
            : `“${report.reportId}” hujjati va PDF fayli o‘chirildi.`,
        );
        await sendMyReports(chatId);
      } catch (error) {
        await reportTelegramError('hujjatni o‘chirish', chatId, error);
      }
      return;
    }

    if (query.data.startsWith('report:')) {
      const reportId = normalizeReportId(query.data.slice('report:'.length));
      await ensureMongo();
      const report = await Report.findOne({ reportId, telegramChatId: chatId }).lean();
      if (!report) {
        await bot.sendMessage(chatId, 'Bu hujjat sizga biriktirilmagan yoki topilmadi.');
        return;
      }
      if (!report.pdfFileId) {
        await bot.sendMessage(chatId, 'Bu hujjat uchun PDF fayl saqlanmagan.');
        return;
      }
      const pdf = await readPdf(report.pdfFileId);
      await bot.sendDocument(chatId, Buffer.from(pdf), {
        filename: `${report.reportId}-QR.pdf`,
        caption: `📄 ${report.reportId}\nMijoz: ${report.customerName}\nHolati: ${report.status}`,
        contentType: 'application/pdf',
      });
    }
  }, 'callback_query'));
}

start();

export default app;