require('dotenv').config();
const express = require('express');
const line = require('@line/bot-sdk');
const cron = require('node-cron');
const axios = require('axios');
const {
  trackParcel,
  trackParcels,
  setUsageReporter,
  tokenCount: THAIPOST_TOKENS,
  PER_TOKEN_DAILY_BARCODES,
} = require('./thaipost');
const store = require('./store');
const { getPendingOrders, buildOrdersReply, orderLink } = require('./slips');
const { flushNotifications } = require('./notifications');
const { cleanupOldSlips, cleanupOrphanFiles } = require('./cleanup');
const { render } = require('./templates');

const config = {
  channelAccessToken: process.env.LINE_CHANNEL_ACCESS_TOKEN,
  channelSecret: process.env.LINE_CHANNEL_SECRET,
};

const client = new line.messagingApi.MessagingApiClient({
  channelAccessToken: config.channelAccessToken,
});

// โควต้าข้อความ push ของเดือนนี้เต็มแล้วหรือยัง
//
// แพ็กเกจฟรีได้เดือนละ 300 ข้อความ เต็มแล้ว LINE ตอบ 429 ทุก push จนรีเซ็ตต้นเดือน
// ถามโควต้าไม่นับเป็นข้อความ แต่ไม่ต้องถามทุกครั้ง จำคำตอบไว้ 5 นาทีพอ
// อัปเกรดแพ็กเกจเมื่อไหร่ บอทกลับมาทำงานเต็มเองภายในไม่กี่นาที ไม่ต้อง deploy
//
// ถามไม่สำเร็จ = ถือว่ายังไม่เต็ม ทำงานแบบเดิม
// เดาว่าเต็มทั้งที่ไม่เต็ม คือลูกค้าไม่ได้แจ้งเตือนทั้งที่ส่งได้
const QUOTA_CACHE_MS = 5 * 60 * 1000;
let quotaFull = false;
let quotaCheckedAt = 0;

async function isPushQuotaFull() {
  if (Date.now() - quotaCheckedAt < QUOTA_CACHE_MS) return quotaFull;

  try {
    const [quota, usage] = await Promise.all([
      client.getMessageQuota(),
      client.getMessageQuotaConsumption(),
    ]);
    // type 'none' = ไม่ได้ตั้งเพดานไว้ ไม่มีวันเต็ม
    quotaFull = quota.type === 'limited' && usage.totalUsage >= quota.value;
  } catch (err) {
    console.error('[QUOTA] ถามโควต้า LINE ไม่สำเร็จ:', err.message);
    quotaFull = false;
  }

  quotaCheckedAt = Date.now();
  return quotaFull;
}

const app = express();

// ทุกครั้งที่ยิงถามไปรษณีย์ บันทึกไว้ว่าวันนี้ใช้โควต้าไปเท่าไหร่แล้ว
//
// เสียบจากตรงนี้ ไม่ใช่ให้ thaipost.js เรียกฐานข้อมูลเอง — ไฟล์นั้นคุยกับไปรษณีย์อย่างเดียว
// ส่วนจุดที่รู้จำนวนเลขจริงมีอยู่ที่นั่นที่เดียว ให้ฝั่งเรียกนับเองเดี๋ยวตกหล่น
setUsageReporter((barcodes, reported, reportedLimit) => {
  store
    .recordThaipostUsage(barcodes, reported, reportedLimit)
    .catch((err) => console.error('[THAIPOST] บันทึกโควต้าไม่สำเร็จ:', err.message));
});

app.post('/webhook', line.middleware(config), async (req, res) => {
  try {
    await Promise.all(req.body.events.map(handleEvent));
    res.status(200).json({ status: 'ok' });
  } catch (err) {
    console.error(err);
    res.status(500).end();
  }
});

async function handleEvent(event) {
  rememberSender(event);

  // ปุ่ม "ดูประวัติทั้งหมด" บนการ์ดตอนมีหลายชิ้น
  // ใช้ postback ไม่ใช่ให้ปุ่มส่งเลขพัสดุเป็นข้อความ เพราะ postback ตอบด้วย reply ได้ (ฟรี)
  // ส่วนทางที่ลูกค้าพิมพ์เลขเองต้องตอบรับก่อนแล้วค่อย push ซึ่งกินโควต้า
  if (event.type === 'postback') {
    const detail = (event.postback?.data || '').match(/^detail:([A-Z]{2}\d{9}[A-Z]{2})$/i);
    if (detail) return replyParcelDetail(event, detail[1].toUpperCase());
    return;
  }

  if (event.type !== 'message') return;

  // รูปที่ลูกค้าส่งเข้ามา
  //
  // ไม่รับสลิปทางแชทแล้ว — รับที่หน้าใบสรุปทางเดียว
  // เพราะหน้านั้นรู้ตั้งแต่แรกว่าเป็นบิลไหน ส่วนทางแชทต้องเดา และเดาได้เฉพาะ
  // ตอนลูกค้ามีบิลค้างใบเดียว มากกว่านั้นร้านต้องมานั่งจับคู่เอง
  //
  // แต่ห้ามเงียบ คนส่งรูปสลิปมาแล้วไม่มีอะไรตอบจะเข้าใจว่าร้านได้รับแล้ว
  // แล้วนั่งรอการยืนยันที่ไม่มีวันมา — ส่งลิงก์บิลไปให้เขาไปต่อได้เลย
  //
  // ไม่มีบิลค้าง = ไม่ได้กำลังจะจ่าย เงียบไว้ ปล่อยให้แอดมินคุยเอง
  // เหมือนที่ทำกับข้อความที่ไม่ใช่คำสั่ง
  //
  // ตอบด้วย replyMessage เท่านั้น (ฟรี ไม่กินโควต้า push)
  if (event.message.type === 'image') {
    let pending;
    try {
      pending = await getPendingOrders(event.source.userId);
    } catch (err) {
      console.error('[SLIP] หาบิลค้างไม่สำเร็จ:', err.message);
      return;
    }
    if (pending.length === 0) return;

    const lines =
      pending.length === 1
        ? [
            await render('slip_via_chat', {}, '🧾 ถ้าเป็นสลิปโอนเงิน รบกวนแนบที่หน้าใบสรุปแทนนะครับ'),
            '',
            `${pending[0].order_number} — ฿${Number(pending[0].total_amount).toLocaleString()}`,
            orderLink(pending[0].id),
            '',
            'กดลิงก์ → เลื่อนหาปุ่ม "แนบสลิปโอนเงิน" ได้เลยครับ 🙏',
          ]
        : [
            await render('slip_via_chat', {}, '🧾 ถ้าเป็นสลิปโอนเงิน รบกวนแนบที่หน้าใบสรุปของบิลนั้นนะครับ'),
            '',
            'บิลที่ยังไม่ได้ชำระ:',
            ...pending.flatMap((o) => [
              '',
              `${o.order_number} — ฿${Number(o.total_amount).toLocaleString()}`,
              orderLink(o.id),
            ]),
            '',
            'กดลิงก์ → เลื่อนหาปุ่ม "แนบสลิปโอนเงิน" ได้เลยครับ 🙏',
          ];

    return client.replyMessage({
      replyToken: event.replyToken,
      messages: [{ type: 'text', text: lines.join('\n') }],
    });
  }

  if (event.message.type !== 'text') return;

  const userText = event.message.text.trim();
  const userId = event.source.userId;

  // คำสั่ง: พัสดุของฉัน — กดเดียวรู้เลยว่าของถึงไหน
  // รับคำที่เคยเขียนอยู่บนปุ่มริชเมนูไว้ทั้งหมด ปุ่มเก่ายังกดได้เหมือนเดิม
  if (
    userText === 'พัสดุของฉัน' ||
    userText === 'รายการ' ||
    userText === 'รายการติดตาม' ||
    userText === 'ติดตามพัสดุ' ||
    userText === 'list'
  ) {
    return replyMyParcels(event, userId);
  }

  // คำสั่ง: ยกเลิกติดตาม
  const cancelMatch = userText.match(/^ยกเลิก\s+([A-Z]{2}\d{9}[A-Z]{2})/i);
  if (cancelMatch) {
    const num = cancelMatch[1].toUpperCase();
    const subs = await store.getAll();
    if (subs[num] && subs[num].userId === userId) {
      await store.unsubscribe(num);
      return client.replyMessage({
        replyToken: event.replyToken,
        messages: [{ type: 'text', text: await render('cancel_ok', { tracking: num }, `✅ ยกเลิกการติดตามพัสดุ ${num} แล้วครับ`) }],
      });
    } else {
      return client.replyMessage({
        replyToken: event.replyToken,
        messages: [{ type: 'text', text: await render('cancel_not_found', { tracking: num }, `ไม่พบพัสดุ ${num} ในรายการติดตามของคุณครับ`) }],
      });
    }
  }

  // คำสั่ง: บิลค้างชำระ
  if (userText === 'บิล' || userText === 'บิลของฉัน' || userText === 'บิลค้างชำระ') {
    try {
      const orders = await getPendingOrders(userId);
      return client.replyMessage({
        replyToken: event.replyToken,
        messages: [{ type: 'text', text: await buildOrdersReply(orders) }],
      });
    } catch (err) {
      console.error('[ORDERS]', err.message);
      return client.replyMessage({
        replyToken: event.replyToken,
        messages: [{ type: 'text', text: 'ขออภัยครับ ดึงข้อมูลบิลไม่สำเร็จ\nรบกวนลองใหม่อีกครั้ง หรือทักหาแอดมินได้เลยครับ 🙏' }],
      });
    }
  }

  // คำสั่ง: ช่องทางติดตามร้าน
  // ลิงก์อยู่ในข้อความที่ร้านแก้เองได้ ไม่ได้ฝังในโค้ด — เพิ่มเพจใหม่ไม่ต้อง deploy
  // LINE ทำ URL ในข้อความให้กดได้อยู่แล้ว ไม่ต้องทำเป็นปุ่ม
  if (userText === 'ช่องทางติดตาม' || userText === 'ช่องทาง' || userText === 'ติดตามร้าน' || userText === 'เพจร้าน') {
    const text = await render('cmd_channels', {}, '');

    // ไม่มีลิงก์สักอัน = ไม่มีอะไรให้ลูกค้ากดต่อ เงียบไว้ดีกว่า
    //
    // ของเดิมเช็คแค่ว่าข้อความว่างไหม ข้อความตั้งต้นที่เขียนว่า
    // "(ยังไม่ได้ใส่ลิงก์ — แก้ข้อความนี้ได้ที่หน้าตั้งค่า)" จึงไม่ว่าง
    // แล้วหลุดไปถึงลูกค้าจริง ๆ — คู่มือสำหรับร้านไปโผล่ในแชทลูกค้า
    //
    // เช็คว่ามี URL ไหมแทน เพราะนั่นคือสิ่งเดียวที่ข้อความนี้มีไว้เพื่อส่งมอบ
    if (!text || !/https?:\/\//i.test(text)) return;
    return client.replyMessage({
      replyToken: event.replyToken,
      messages: [{ type: 'text', text }],
    });
  }

  // คำสั่ง: ช่วยเหลือ
  if (userText === 'ช่วยเหลือ' || userText === 'help' || userText === '?') {
    return client.replyMessage({
      replyToken: event.replyToken,
      messages: [{
        type: 'text',
        text: await render('cmd_help', {}, '📌 พิมพ์เลขพัสดุเพื่อติดตาม หรือ "บิล" เพื่อดูบิลค้างชำระครับ'),
      }],
    });
  }

  const trackingNumber = extractTrackingNumber(userText);

  // ไม่ใช่เลขพัสดุและไม่ใช่คำสั่ง → เงียบไว้ ปล่อยให้แอดมินคุยกับลูกค้าเอง
  if (!trackingNumber) return;

  await client.replyMessage({
    replyToken: event.replyToken,
    messages: [{ type: 'text', text: `🔍 กำลังตรวจสอบพัสดุ ${trackingNumber} ...` }],
  });

  try {
    const result = await trackParcel(trackingNumber);
    const sorted = [...result].reverse();
    const latest = sorted[0];

    // ถ้าไม่พบข้อมูล
    if (!latest) {
      return await client.pushMessage({
        to: userId,
        messages: [{ type: 'text', text: await render('track_not_found', { tracking: trackingNumber }, `ไม่พบข้อมูลพัสดุ ${trackingNumber} ครับ`) }],
      });
    }

    const flexMessage = buildFlexMessage(trackingNumber, result);
    let notifyText = '';

    if (isDelivered(latest.status)) {
      notifyText = await render('parcel_delivered', { tracking: trackingNumber }, `✅ พัสดุ ${trackingNumber} นำจ่ายสำเร็จแล้วครับ`);
    } else {
      const existing = (await store.getAll())[trackingNumber];
      await store.subscribe(trackingNumber, userId, latest.status);
      notifyText = existing
        ? `🔔 อัปเดตการติดตามพัสดุ ${trackingNumber} แล้วครับ`
        : await render('track_subscribed', { tracking: trackingNumber }, `🔔 ระบบจะแจ้งเตือนอัตโนมัติเมื่อสถานะพัสดุ ${trackingNumber} เปลี่ยนแปลงครับ`);
    }

    // รวมเป็นคำขอเดียว: LINE นับโควต้าตาม "จำนวนคนที่ส่งถึง" ไม่ใช่จำนวนข้อความในคำขอ
    // แยกเป็น 2 คำขอแบบเดิมจึงโดนนับ 2 ทั้งที่ส่งให้คนเดียว
    // (ส่งได้สูงสุด 5 ข้อความต่อคำขอ ตรงนี้ใช้ 2)
    await client.pushMessage({
      to: userId,
      messages: [flexMessage, { type: 'text', text: notifyText }],
    });
  } catch (err) {
    console.error(err);
    await client.pushMessage({
      to: userId,
      messages: [{ type: 'text', text: await render('track_error', { tracking: trackingNumber }, `ไม่สามารถตรวจสอบพัสดุ ${trackingNumber} ได้`) }],
    });
  }
}

// ลบสลิปเก่าวันละครั้ง ตี 3 เวลาไทย (ช่วงคนไม่ใช้งาน)
cron.schedule('0 20 * * *', async () => {
  try {
    await cleanupOldSlips();
    await cleanupOrphanFiles();
  } catch (err) {
    console.error('[CLEANUP] cron error:', err.message);
  }
});

// ส่งคิวข้อความที่หน้าแอดมินหยอดไว้ (เช่น ยืนยันเงินแล้ว)
// รันทุก 1 นาที ไม่จำกัดเวลา เพราะลูกค้าเพิ่งส่งสลิปแล้วรออยู่
cron.schedule('* * * * *', async () => {
  try {
    // โควต้า LINE เต็มแล้วไม่ต้องไปดึงสถานะจากไปรษณีย์มาประกอบการ์ด เพราะยังไงก็ส่งไม่ออก
    // คืน null ให้คิวตกไปใช้ข้อความสำรอง แถวจะไปขึ้นในกล่องส่งไม่สำเร็จให้ร้านคัดลอกไปส่งเองเหมือนเดิม
    await flushNotifications(client, async (trackingNumber) =>
      (await isPushQuotaFull()) ? null : buildParcelCard(trackingNumber)
    );
  } catch (err) {
    console.error('[NOTIFY] cron error:', err.message);
  }
});

// ตรวจสถานะทุก 30 นาที ตลอด 24 ชั่วโมง (batch ทุกเลขในคำขอเดียว)
//
// เดิมหยุดตอนกลางคืน ซึ่งไม่ได้แค่ทำให้ช้า — มันทำข้อความหาย
// ตอนปิด cron ไม่แตะ last_status เลย พอเช้ามาเทียบทีเดียวจึงเห็นแค่ขั้นสุดท้าย
// พัสดุที่ออกไปนำจ่ายตี 5 แล้วถึงมือตอน 7 โมง ลูกค้าได้แค่ "นำจ่ายสำเร็จ"
// ไม่เคยได้ "กำลังนำจ่าย" ซึ่งเป็นอันเดียวที่บอกให้อยู่บ้านรอรับปลาเป็น
//
// เปิดตลอดไม่ได้แปลว่าเปลืองโควต้า LINE ขึ้น จำนวนขั้นที่แจ้งเท่าเดิม แค่ตรงเวลาขึ้น
//
// ความถี่ต้องคิดจากโควต้า "API ไปรษณีย์" ซึ่งนับเป็นเลขพัสดุ ไม่ใช่จำนวนคำขอ
// บัญชีละ 1,000 เลข/วัน — รวมทุกเลขไว้ในคำขอเดียวก็ยังนับทุกเลขอยู่ดี
// พอเกินโควต้า ไปรษณีย์ตอบ 200 พร้อม body ว่า over quota แล้วทุกใบหยุดอัปเดต
// รวมถึงปุ่ม "พัสดุของฉัน" ที่ลูกค้ากดเช็คเองด้วย
//
// เดิมทุก 10 นาที = กล่องละ 144 ครั้ง/วัน แค่ 7 กล่องก็เต็ม
// วันที่ 15 ก.ย. 69 หลังส่งของล็อตใหญ่ โควต้าหมดตั้งแต่เช้า ลูกค้ากดเช็คเองก็ไม่ได้
//
// ทุก 30 นาที = กล่องละ 48 ครั้ง/วัน → token สองตัว (ดู thaipost.js) รับได้ ~40 กล่อง
// ถ้าเหลือ token เดียวรับได้แค่ ~20 กล่อง — ส่งของล็อตใหญ่จนโควต้าเต็มบ่อย ๆ ให้ขยับเป็นทุกชั่วโมง
// ที่เสียคือถ้านำจ่ายเสร็จภายใน 30 นาที ลูกค้าจะได้แค่ "นำจ่ายสำเร็จ"
// ซึ่งเกิดไม่บ่อย — จากออกไปนำจ่ายถึงส่งถึงมือปกติกินเวลาหลายชั่วโมง
//
// โควต้าข้อความ LINE ของเดือนเต็มเมื่อไหร่ ไม่เช็คเลยทั้งรอบ
// เช็คไปก็แจ้งใครไม่ได้ (push โดน 429 ทุกข้อความ) เสียโควต้าไปรษณีย์เปล่า ๆ
// ช่วงนั้นลูกค้ากด "พัสดุของฉัน" เช็คเอง ซึ่งตอบกลับฟรีและดึงสถานะสดทุกครั้งอยู่แล้ว
//
// ที่เสียคือบิลไม่ถูกปิดอัตโนมัติ — ปิดตอนลูกค้ากดแล้วเจอว่าถึง (closeDelivered)
// ใบที่ไม่มีใครกด ร้านกด "ถึงแล้ว" เอง หรือรอ cron กลับมา
// cron กลับมาเช็คเองเมื่อโควต้ารีเซ็ตต้นเดือนหรืออัปเกรดแพ็กเกจ
const NOTIFY_TIERS_DEFAULT = [1, 3, 4, 5];

// สถานะที่เกิดนานกว่านี้แล้วไม่ push ซิงก์หลังบ้านอย่างเดียว
//
// ตอน cron กลับมาหลังหยุดไปครึ่งเดือน สถานะที่ค้างไว้จะเปลี่ยนพร้อมกันทุกใบ
// ถ้าแจ้งหมด ลูกค้าได้ "นำจ่ายสำเร็จ" ของปลาที่รับไปเป็นอาทิตย์แล้ว
// และโควต้าที่เพิ่งได้คืนมาหมดไปกับข่าวเก่าทั้งก้อน
// ปกติ cron เห็นสถานะใหม่ภายในครึ่งชั่วโมง 12 ชั่วโมงจึงเผื่อไปรษณีย์ขึ้นข้อมูลช้าไว้เหลือ ๆ
const STALE_PUSH_HOURS = 12;

// โควต้า LINE เต็มแล้วต้องช้าลง ไม่ใช่หยุด
//
// รอบเช็คทำสามอย่าง: ซิงก์สถานะ · ปิดบิลเมื่อของถึง · push แจ้งลูกค้า
// มีแค่อย่างที่สามที่กินโควต้า LINE แต่ของเดิม return ทิ้งทั้งรอบ
// พ.ย. 69 บิลจึงไม่ปิดเองติดกัน 6 วัน ร้านต้องไล่กด "ถึงแล้ว" เองทีละใบ
//
// แต่จะปล่อยให้วิ่งเต็มความถี่ก็ไม่ได้ เพราะรอบเช็คกินโควต้า "ไปรษณีย์"
// ซึ่งช่วงที่ LINE ตันคือช่วงที่ลูกค้าต้องกด "พัสดุของฉัน" เช็คเอง
// กินหมดเมื่อไหร่ลูกค้าก็เช็คไม่ได้ด้วย เท่ากับตันสองทางพร้อมกัน
//
// ลดเหลือ 2 ชั่วโมงครั้ง (12 รอบ/วัน แทน 48) — บิลยังปิดเอง สถานะยังตรง
// และเหลือโควต้าไปรษณีย์ให้ลูกค้ากดเช็คเองได้ทั้งวัน
const SLOW_ROUND_EVERY_HOURS = 2;

cron.schedule('*/30 * * * *', async () => {
  const quotaFull = await isPushQuotaFull();

  // cron ยิงทุก 30 นาที — เอาเฉพาะรอบ :00 ของชั่วโมงคู่
  const now = new Date();
  const slowRound = now.getMinutes() < 30 && now.getHours() % SLOW_ROUND_EVERY_HOURS === 0;

  if (quotaFull && !slowRound) {
    console.log('[CRON] โควต้า LINE เต็ม — รอบนี้ข้าม เช็คทุก 2 ชั่วโมงแทนเพื่อสงวนโควต้าไปรษณีย์');
    return;
  }

  const subs = await store.getAll();
  const keys = Object.keys(subs);
  if (keys.length === 0) return;

  console.log(`[CRON] Batch checking ${keys.length} parcel(s) in 1 API call...`);

  try {
    const tiers = (await store.getPushTiers()) || NOTIFY_TIERS_DEFAULT;

    // 1 API call สำหรับทุกเลขพัสดุ
    // ยิงทีเดียวหลายสิบเลข ให้เวลามากกว่าค่าปกติที่ตั้งไว้เผื่อตอนลูกค้ากดเช็คเอง
    const allResults = await trackParcels(keys, { timeout: 30 * 1000 });

    // เก็บของลูกค้าคนเดียวกันไว้ก่อน แล้วส่งทีเดียวตอนจบ
    // LINE นับโควต้าตามจำนวนคนรับ ไม่ใช่จำนวนข้อความ — คนที่มี 3 กล่อง
    // ขยับพร้อมกันจึงควรเสีย 1 ไม่ใช่ 3 (ร้านมักส่งหลายกล่องพร้อมกัน
    // ของเลยวิ่งผ่านศูนย์คัดแยกพร้อมกันไปด้วย เกิดพร้อมกันบ่อยกว่าที่คิด)
    const pending = new Map();

    for (const trackingNumber of keys) {
      const { userId, lastStatus, orderId } = subs[trackingNumber];
      const result = allResults[trackingNumber] || [];
      const sorted = [...result].reverse();
      const latest = sorted[0];
      if (!latest) continue;

      // ตรงกับของไปรษณีย์อยู่แล้ว ไม่ต้องทำอะไรทั้งนั้น
      if (latest.status === lastStatus) continue;

      // ไม่ตรง = ซิงก์หลังบ้านให้ตรงเสมอ ไม่ว่าจะแจ้งลูกค้าหรือไม่
      // แยกขาดจากการตัดสินใจ push เพื่อให้ฐานข้อมูลสะท้อนไปรษณีย์ตลอดเวลา
      // ไม่งั้นขั้นที่เลือกไม่แจ้งจะค้าง แล้วรอบหน้าเทียบผิดทั้งหมด
      await store.updateStatus(trackingNumber, latest.status);

      const currentTier = statusTier(latest.status);
      const lastTier = statusTier(lastStatus);

      // ครั้งแรกที่เห็นพัสดุใบนี้ ส่งการ์ดเสมอไม่ว่าจะอยู่ขั้นไหน
      //
      // sync_parcel_subscription แทรกแถวโดยไม่ใส่ last_status (= null → ขั้น -1)
      // ถ้าร้านคีย์เลขช้ากว่าที่ไปรษณีย์สแกนขั้นแรกไปแล้ว ขั้น 1 จะถูกข้ามทั้งขั้น
      // ลูกค้าเลยไม่ได้การ์ดสักใบจนกว่าจะถึงนำจ่าย ทั้งที่เพิ่งได้เลขพัสดุไปหมาด ๆ
      // ไม่ได้เพิ่มโควต้า เพราะแทนที่การ์ดใบแรกที่ควรได้อยู่แล้วแต่ไม่เคยได้
      const firstSighting = lastTier < 0;

      // นอกจากนั้นเทียบว่า "เปลี่ยนขั้น" ไม่ใช่ "ขั้นสูงขึ้น" — นำจ่ายไม่สำเร็จ
      // แล้ววนกลับมานำจ่ายใหม่ (4 → 3) เป็นการถอยหลัง ซึ่งลูกค้าต้องรู้พอ ๆ กัน
      // hop ย่อยในขั้นเดียวกัน (201 → 206 → 211) ยังยุบเหลือครั้งเดียวเหมือนเดิม
      //
      // และต้องเป็นสถานะที่เพิ่งเกิด (ดู STALE_PUSH_HOURS) ของเก่าซิงก์หลังบ้านอย่างเดียว
      if (
        (firstSighting || (currentTier !== lastTier && tiers.includes(currentTier))) &&
        isFresh(latest.status_date)
      ) {
        if (!pending.has(userId)) pending.set(userId, []);
        pending.get(userId).push({ trackingNumber, latest, result });
      }

      // เลิกติดตามเมื่อถึงมือผู้รับจริงเท่านั้น
      // เดิมเลิกตั้งแต่ 3xx (กำลังนำจ่าย) ลูกค้าเลยไม่เคยได้แจ้งตอนของถึงจริง
      if (isDelivered(latest.status)) {
        // ปิดบิลให้ด้วย ไม่ใช่แค่หยุดติดตาม — ไปรษณีย์เพิ่งยืนยันว่าถึงมือแล้ว
        // ร้านจะได้ไม่ต้องไล่กด "ถึงแล้ว" เองทีละใบ
        await store.unsubscribe(trackingNumber);
        await store.markDelivered(orderId, parseStatusDate(latest.status_date), trackingNumber);
        console.log(`[CRON] ${trackingNumber} delivered, unsubscribed.`);
      }
    }

    // โควต้าเต็มก็ไม่ต้องยิง — LINE ตอบ 429 ทุกข้อความอยู่แล้ว
    // ส่วนที่สำคัญกว่า (ซิงก์สถานะ · ปิดบิล) ทำไปเรียบร้อยแล้วข้างบน
    if (quotaFull) {
      if (pending.size > 0) {
        console.log(`[CRON] โควต้า LINE เต็ม — ข้าม push ${pending.size} คน (ซิงก์สถานะและปิดบิลแล้ว)`);
      }
      return;
    }

    for (const [userId, updates] of pending) {
      try {
        await sendParcelUpdates(userId, updates);
      } catch (err) {
        // คนเดียวส่งไม่ผ่านไม่ควรทำให้คนที่เหลือในรอบนี้อดไปด้วย
        console.error(`[CRON] push ให้ ${userId} ไม่สำเร็จ:`, err.message);
      }
    }
  } catch (err) {
    console.error(`[CRON] Batch error:`, err.message);
  }
});

/**
 * การ์ดสถานะพัสดุใบเดียว สำหรับคิว line_notifications ที่ใส่เลขพัสดุมา
 *
 * ดึงสถานะสดตอนจะส่ง ไม่ใช่ตอนที่ร้านกดปุ่ม — ระหว่างนั้นของอาจขยับไปแล้ว
 * คืน null เมื่อประกอบไม่ได้ ให้ฝั่งคิวตกไปใช้ข้อความสำรองแทน
 */
async function buildParcelCard(trackingNumber) {
  try {
    const items = await trackParcel(trackingNumber);
    const bubble = buildParcelBubble(trackingNumber, items, true);
    if (!bubble) return null;

    const latest = [...items].reverse()[0];
    return {
      type: 'flex',
      altText: await render(
        'parcel_update',
        {
          tracking: trackingNumber,
          status: latest.status_description || latest.status,
          location: latest.location || '',
          time: formatDate(latest.status_date),
        },
        `พัสดุ ${trackingNumber}: ${latest.status_description || latest.status}`
      ),
      contents: bubble,
    };
  } catch (err) {
    console.error(`[NOTIFY] สร้างการ์ด ${trackingNumber} ไม่สำเร็จ:`, err.message);
    return null;
  }
}

/**
 * ส่งอัปเดตพัสดุของลูกค้าหนึ่งคน — หนึ่งคำขอ หนึ่งก้อน ไม่ว่าจะกี่กล่อง
 *
 * เดิมส่งข้อความสรุปนำหน้าการ์ดด้วย ซึ่งซ้ำกับการ์ดทุกบรรทัด
 * (เลขพัสดุ · สถานะ · สถานที่ · เวลา มีอยู่ในการ์ดครบอยู่แล้ว)
 * ตัดออกไม่เสียข้อมูลอะไร เพราะ altText ของการ์ดคือบรรทัดที่โผล่
 * บนหน้าจอล็อกและในรายการแชทอยู่แล้ว — ที่ซ้ำคือส่วนที่อยู่ในห้องแชท
 *
 * กล่องเดียว  การ์ดเต็มพร้อมประวัติการเคลื่อนไหว
 * หลายกล่อง  การ์ดเรียงให้ปัดดูทีละใบ
 */
async function sendParcelUpdates(userId, updates) {
  const shown = updates.slice(0, CAROUSEL_MAX);

  // altText = บรรทัดสรุปนอกห้องแชท ร้านแก้คำได้จากหน้าตั้งค่า
  // ต้องบรรทัดเดียว ขึ้นบรรทัดใหม่ในนี้จะถูกยุบเป็นช่องว่างบนแบนเนอร์อยู่ดี
  const alts = await Promise.all(
    shown.map(({ trackingNumber, latest }) =>
      render(
        'parcel_update',
        {
          tracking: trackingNumber,
          status: latest.status_description || latest.status,
          location: latest.location || '',
          time: formatDate(latest.status_date),
        },
        `พัสดุ ${trackingNumber}: ${latest.status_description || latest.status}`
      )
    )
  );

  // ใบย่อเสมอ ไม่ว่ากล่องเดียวหรือหลายกล่อง
  //
  // ใบเต็มพ่วง "ประวัติการเคลื่อนไหว" มาด้วย ซึ่งยาวขึ้นเรื่อย ๆ ตามระยะทาง
  // พัสดุข้ามภาคจะมี 6-8 บรรทัด กินจอทั้งจอในแชทที่ร้านกับลูกค้าคุยงานกันอยู่
  // และเป็นข้อมูลที่ลูกค้าเพิ่งเห็นไปแล้วในการ์ดใบก่อน
  //
  // ใบย่อตัดประวัติออก เหลือ 4 ขั้น + สถานะล่าสุด แล้วแปะปุ่ม "ดูประวัติ"
  // ซึ่งตอบด้วย postback → reply ฟรี กดดูได้ไม่จำกัด ไม่กินโควต้า
  const bubbles = shown.map(
    ({ trackingNumber, result }) =>
      buildParcelBubble(trackingNumber, result, true) || buildPendingBubble(trackingNumber)
  );

  const message = {
    type: 'flex',
    // LINE ตัด altText ที่ 400 ตัวอักษร ตัดเองก่อนจะได้ไม่ขาดกลางคำ
    altText: alts.join(' · ').slice(0, 380),
    contents: bubbles.length === 1 ? bubbles[0] : { type: 'carousel', contents: bubbles },
  };

  await client.pushMessage({ to: userId, messages: [message] });
}

// จัดกลุ่มสถานะพัสดุตามหลักร้อย เพื่อยุบ hop ย่อยที่ push ซ้ำ ๆ
// null/ค่าอ่านไม่ได้ = -1 เพื่อให้สถานะจริงครั้งแรกนับเป็น "ขึ้นกลุ่มใหม่" เสมอ
function statusTier(status) {
  const n = parseInt(status);
  return Number.isNaN(n) ? -1 : Math.floor(n / 100);
}

/**
 * ตอบว่าพัสดุของลูกค้าอยู่ไหนแล้ว จบในกดเดียว
 *
 * เดิมแยกเป็นสองปุ่ม แล้วไม่มีปุ่มไหนตอบคำถามนี้ได้จริง
 *   "ติดตามพัสดุ"   ตอบว่าให้พิมพ์เลขมา — ปุ่มริชเมนูส่งข้อความตายตัว
 *                   ส่งเลขแทนลูกค้าไม่ได้ ปุ่มจึงทำได้แค่สั่งให้ลูกค้าพิมพ์เอง
 *   "รายการติดตาม"  ตอบมาเป็นเลขพัสดุเปล่า ๆ ไม่มีสถานะ
 *                   ต้องก๊อปเลขจากคำตอบส่งกลับเข้ามาอีกที ถึงจะรู้ว่าของอยู่ไหน
 *
 * ลูกค้าไม่เคยพิมพ์เลขเอง ร้านเป็นคนใส่ตอนส่งของแล้วระบบผูกให้เอง
 * แจ้งเตือนอัตโนมัติเด้งเฉพาะตอนสถานะเปลี่ยน — ช่วงที่ยังไม่เปลี่ยนคือช่วงที่คนเปิดมาเช็กเอง
 * ตรงนั้นแหละที่ต้องตอบให้ได้
 *
 * ยิง API ไปรษณีย์ครั้งเดียวต่อการกด ไม่ว่าจะติดตามอยู่กี่ชิ้น
 */
async function replyMyParcels(event, userId) {
  const subs = await store.getAll();
  const myNumbers = Object.entries(subs)
    .filter(([, v]) => v.userId === userId)
    .map(([num]) => num);

  if (myNumbers.length === 0) return replyNothingInTransit(event, userId);

  let items;
  try {
    items = await trackParcels(myNumbers);
  } catch (err) {
    // ไปรษณีย์ล่มก็ยังบอกได้ว่ากำลังตามเลขอะไรอยู่ ดีกว่าเงียบใส่ลูกค้า
    console.error('[MY_PARCELS]', err.message);
    const lines = [await render('list_header', {}, '📦 พัสดุที่กำลังติดตาม:'), ''];
    myNumbers.forEach((num, i) => lines.push(`${i + 1}. ${num}`));
    lines.push('', 'ตอนนี้ดึงสถานะจากไปรษณีย์ไม่ได้ รบกวนลองใหม่อีกครั้งครับ 🙏');
    return client.replyMessage({
      replyToken: event.replyToken,
      messages: [{ type: 'text', text: lines.join('\n') }],
    });
  }

  await closeDelivered(myNumbers, subs, items);

  // ชิ้นเดียว ส่งการ์ดเต็มพร้อมประวัติการเคลื่อนไหว
  if (myNumbers.length === 1 && (items[myNumbers[0]] || []).length > 0) {
    return client.replyMessage({
      replyToken: event.replyToken,
      messages: [buildFlexMessage(myNumbers[0], items[myNumbers[0]])],
    });
  }

  // หลายชิ้น เรียงการ์ดให้ปัดดูทีละใบ
  // ของเดิมตกไปเป็นข้อความเปล่า ๆ ทั้งที่ชิ้นเดียวได้การ์ดสวย ๆ
  // กลายเป็นว่ายิ่งมีของหลายชิ้น ยิ่งดูยาก ทั้งที่ควรจะกลับกัน
  const shown = myNumbers.slice(0, CAROUSEL_MAX);
  const bubbles = shown.map(
    (num) => buildParcelBubble(num, items[num] || [], true) || buildPendingBubble(num)
  );

  const messages = [{
    type: 'flex',
    altText: `📦 พัสดุที่กำลังติดตาม ${myNumbers.length} ชิ้น`,
    contents: { type: 'carousel', contents: bubbles },
  }];

  // เกินที่ carousel รับได้ บอกไปตรง ๆ ว่ายังมีอีก ดีกว่าหายเงียบ
  const footer = await render('list_footer', {}, '');
  const extra = myNumbers.length - shown.length;
  const note = [
    extra > 0 ? `ยังมีอีก ${extra} ชิ้น ส่งเลขพัสดุมาเพื่อดูทีละชิ้นได้ครับ` : '',
    footer,
  ].filter(Boolean).join('\n');
  if (note) messages.push({ type: 'text', text: note });

  return client.replyMessage({ replyToken: event.replyToken, messages });
}

/**
 * ของที่ไปรษณีย์บอกว่าถึงแล้ว ปิดบิลและเลิกติดตามตอนลูกค้ากดเลย ไม่รอ cron
 *
 * ช่วงโควต้า LINE เต็ม cron หยุดเช็ค การกดของลูกค้าจึงเป็นทางเดียวที่บิลจะถูกปิด
 * ใบนี้ยังขึ้นในคำตอบรอบนี้ตามปกติ (ลูกค้าเห็นว่านำจ่ายสำเร็จ) กดครั้งหน้าจะขึ้นเป็น "กล่องล่าสุด" แทน
 */
async function closeDelivered(numbers, subs, items) {
  for (const num of numbers) {
    const latest = [...(items[num] || [])].reverse()[0];
    if (!latest || !isDelivered(latest.status)) continue;

    try {
      await store.unsubscribe(num);
      await store.markDelivered(subs[num].orderId, parseStatusDate(latest.status_date), num);
      console.log(`[MY_PARCELS] ${num} delivered, unsubscribed.`);
    } catch (err) {
      // ปิดไม่ผ่านไม่ควรทำให้ลูกค้าไม่ได้คำตอบ — กดครั้งหน้าหรือ cron รอบถัดไปจะลองใหม่
      console.error(`[MY_PARCELS] ปิด ${num} ไม่สำเร็จ:`, err.message);
    }
  }
}

/**
 * กด "พัสดุของฉัน" แล้วไม่มีของที่กำลังเดินทาง
 *
 * ของที่ส่งถึงแล้วหลุดจากรายการติดตามทันที ถ้าตอบแค่ว่าไม่มีพัสดุ ลูกค้าที่ยังไม่รู้ว่าของถึง
 * (คนที่บ้านรับแทน / ข้อความแจ้งส่งไม่ออกตอนโควต้า LINE เต็ม) จะเข้าใจว่าร้านยังไม่ส่ง
 * เคสจริง 15 ก.ย. 69 — เมื่อวานลูกค้ายังเห็นการ์ด วันนี้กดแล้วบอทบอกว่ายังไม่มีพัสดุ
 *
 * มีกล่องที่ถึงภายใน LAST_DELIVERED_DAYS วัน → บอกว่ากล่องล่าสุดถึงเมื่อไหร่ พร้อมการ์ดจากไปรษณีย์
 * (มีชื่อผู้รับ ลูกค้าจะรู้ว่าใครรับไว้) ไม่มี → ข้อความเดิม
 */
async function replyNothingInTransit(event, userId) {
  const last = await store.getLastDelivered(userId, LAST_DELIVERED_DAYS);

  if (!last) {
    return client.replyMessage({
      replyToken: event.replyToken,
      messages: [{ type: 'text', text: await render('list_empty', {}, '📭 ไม่มีพัสดุที่กำลังติดตามอยู่ครับ') }],
    });
  }

  const tracking = last.tracking_number.trim().toUpperCase();
  let items = [];
  try {
    items = await trackParcel(tracking);
  } catch (err) {
    // ไปรษณีย์ล่มก็ยังตอบได้ ใช้เวลาที่บันทึกไว้ตอนปิดบิลแทน
    console.error('[MY_PARCELS] ดึงกล่องล่าสุดไม่สำเร็จ:', err.message);
  }

  // เวลาจากไปรษณีย์ก่อน — บิลที่ปิดก่อนแก้ครั้งนี้ delivered_at คือเวลาที่บอทเห็น ไม่ใช่เวลาที่ของถึง
  const delivered = [...items].reverse().find((item) => isDelivered(item.status));
  const time = formatThaiTime(
    (delivered && parseStatusDate(delivered.status_date)) || new Date(last.delivered_at)
  );

  const text = await render(
    'list_last_delivered',
    { tracking, time, order_number: last.order_number || '' },
    `📭 ตอนนี้ไม่มีพัสดุที่กำลังเดินทางครับ\n\n✅ กล่องล่าสุด ${tracking}\nนำจ่ายสำเร็จเมื่อ ${time}`
  );

  // การ์ดก่อน ข้อความปิดท้าย — การ์ดเต็มมีประวัติยาว บรรทัดล่างสุดคือที่ลูกค้าเห็นก่อน
  const messages = [{ type: 'text', text }];
  if (items.length > 0) messages.unshift(buildFlexMessage(tracking, items));

  return client.replyMessage({ replyToken: event.replyToken, messages });
}

/**
 * จำว่าใครทักมา ให้หน้าร้านมีรายชื่อให้เลือกตอนผูกบัญชี LINE เข้ากับบิล
 *
 * บิลผูกบัญชีตอนลูกค้าเปิดลิงก์ใบสรุปในแอป LINE ซึ่งผูกผิดบัญชีได้ง่าย
 * ผูกผิดแล้วแจ้งเตือนหายเงียบ เพราะ LINE ตอบสำเร็จให้ push ที่ส่งหาคนที่ไม่ได้แอด OA
 * ของเดิมแก้ได้ทางเดียวคือให้ลูกค้าเปิดลิงก์ใหม่ ทั้งที่ร้านเปิดแชทคนนั้นค้างอยู่แล้ว
 *
 * id ของเขาผ่านมือบอทมาตลอดทุกครั้งที่ทักเข้ามา แค่ไม่เคยเก็บไว้
 * (LINE ไม่มี API ให้ดึงรายชื่อเพื่อนย้อนหลัง — 403 สำหรับบัญชีที่ไม่ได้รับรอง)
 *
 * ไม่ await ที่ฝั่งเรียก — ลูกค้าไม่ควรต้องรอให้งานข้างเคียงเสร็จก่อนได้คำตอบ
 */
function rememberSender(event) {
  const userId = event.source?.userId;
  if (!userId) return;

  // บล็อกหรือลบ OA — เอาออกจากรายการทันที บัญชีนี้ push ไปก็ไม่ถึงแล้ว
  if (event.type === 'unfollow') {
    store.forgetContact(userId).catch((err) => console.error('[CONTACT]', err.message));
    return;
  }

  // follow = เพิ่งแอด OA ส่วน message/postback = ทักหรือกดปุ่ม ทั้งหมดแปลว่ายังคุยกันได้
  if (!['message', 'postback', 'follow'].includes(event.type)) return;

  (async () => {
    // ดึงชื่อสดทุกครั้ง ลูกค้าเปลี่ยนชื่อ LINE แล้วรายการต้องเปลี่ยนตาม ไม่งั้นร้านหาไม่เจอ
    // getProfile ไม่นับโควต้าข้อความ ยิงบ่อยแค่ไหนก็ไม่เสียอะไร
    let profile = null;
    try {
      profile = await client.getProfile(userId);
    } catch (err) {
      // ขอไม่ได้ก็ยังเก็บ id ไว้ ดีกว่าทิ้งทั้งแถวเพราะไม่มีชื่อ
      console.error('[CONTACT] ขอโปรไฟล์ไม่สำเร็จ:', err?.status || err.message);
    }
    await store.rememberContact(userId, profile?.displayName, profile?.pictureUrl);
  })().catch((err) => console.error('[CONTACT]', err.message));
}

/** กดดูประวัติจากการ์ดในชุด — ตอบการ์ดเต็มกลับไปใบเดียว */
async function replyParcelDetail(event, trackingNumber) {
  const replySorry = async () =>
    client.replyMessage({
      replyToken: event.replyToken,
      messages: [{
        type: 'text',
        text: await render('track_error', { tracking: trackingNumber },
          'ตอนนี้ดึงข้อมูลจากไปรษณีย์ไม่ได้ รบกวนลองใหม่อีกครั้งครับ 🙏'),
      }],
    });

  try {
    const items = await trackParcel(trackingNumber);

    // ไปรษณีย์ไม่ส่งข้อมูลเลขนี้กลับมา แต่ห้ามตอบว่า "ไม่พบข้อมูลพัสดุหมายเลข ..."
    //
    // เลขนี้มาจากปุ่มบนการ์ดที่เราส่งไปเอง ไม่ใช่เลขที่ลูกค้าพิมพ์มา
    // การ์ดใบนั้นจะเกิดขึ้นได้ก็ต่อเมื่อไปรษณีย์เคยตอบข้อมูลเลขนี้มาแล้ว
    // คำตอบว่างจึงแปลว่า "ตอนนี้ดึงไม่ได้" เท่านั้น ไม่มีทางแปลว่าพัสดุไม่มีอยู่จริง
    //
    // ของเดิมตกไปที่ข้อความสำรองใน buildFlexMessage ซึ่งบอกลูกค้าว่าไม่พบเลขนี้
    // ลูกค้าที่ของกำลังเดินทางอยู่ดี ๆ จะเข้าใจว่าของหาย แล้วทักมาถามร้าน
    if (items.length === 0) {
      console.error(`[DETAIL] ไปรษณีย์ไม่ตอบข้อมูล ${trackingNumber} ทั้งที่เลขนี้มาจากการ์ดของเราเอง`);
      return replySorry();
    }

    return client.replyMessage({
      replyToken: event.replyToken,
      messages: [buildFlexMessage(trackingNumber, items)],
    });
  } catch (err) {
    console.error('[DETAIL]', err.message);
    return replySorry();
  }
}

/** ใบสำหรับพัสดุที่ไปรษณีย์ยังไม่มีข้อมูล — ไม่งั้นการ์ดหายไปเฉย ๆ โดยไม่บอกอะไร */
function buildPendingBubble(trackingNumber) {
  return {
    type: 'bubble',
    size: 'mega',
    header: {
      type: 'box',
      layout: 'vertical',
      backgroundColor: '#999999',
      paddingAll: 'lg',
      contents: [
        { type: 'text', text: '📦 ติดตามพัสดุไปรษณีย์ไทย', color: '#FFFFFF', weight: 'bold', size: 'md' },
        { type: 'text', text: trackingNumber, color: '#EEEEEE', size: 'sm', margin: 'xs' },
      ],
    },
    body: {
      type: 'box',
      layout: 'vertical',
      paddingAll: 'lg',
      contents: [
        { type: 'text', text: 'ยังไม่มีข้อมูลจากไปรษณีย์', size: 'sm', color: '#111111', weight: 'bold', wrap: true },
        { type: 'text', text: 'ปกติขึ้นหลังร้านนำของเข้าระบบแล้วครับ', size: 'xs', color: '#888888', margin: 'sm', wrap: true },
      ],
    },
  };
}

function extractTrackingNumber(text) {
  const match = text.match(/[A-Z]{2}\d{9}[A-Z]{2}/i);
  return match ? match[0].toUpperCase() : null;
}

function formatDate(dateStr) {
  if (!dateStr) return '-';
  return dateStr.replace(/\+07:00$/, '').trim();
}

/**
 * เวลาของสถานะจากไปรษณีย์ รูปแบบ "14/09/2569 17:28:09+07:00" (ปี พ.ศ. เวลาไทย)
 * อ่านไม่ออกคืน null — ผู้เรียกทุกที่ต้องมีทางไปต่อ
 */
function parseStatusDate(dateStr) {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(dateStr || '');
  if (!m) return null;

  const year = Number(m[3]);
  const date = new Date(Date.UTC(
    year > 2400 ? year - 543 : year,
    Number(m[2]) - 1,
    Number(m[1]),
    Number(m[4]) - 7, // เวลาไทย → UTC
    Number(m[5]),
    Number(m[6] || 0)
  ));
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * สถานะนี้เพิ่งเกิดพอจะแจ้งลูกค้าไหม
 * อ่านเวลาไม่ออกถือว่าใหม่ แจ้งตามเดิม — ดีกว่าเงียบใส่ลูกค้าเพราะไปรษณีย์เปลี่ยนรูปแบบวันที่
 */
function isFresh(dateStr) {
  const at = parseStatusDate(dateStr);
  return !at || Date.now() - at.getTime() < STALE_PUSH_HOURS * 60 * 60 * 1000;
}

/** "15/09/2569 13:05 น." — เวลาไทย ปี พ.ศ. แบบที่ไปรษณีย์ใช้ ไม่พึ่ง locale ของเครื่องที่รันบอท */
function formatThaiTime(date) {
  const t = new Date(date.getTime() + 7 * 60 * 60 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(t.getUTCDate())}/${pad(t.getUTCMonth() + 1)}/${t.getUTCFullYear() + 543} ` +
    `${pad(t.getUTCHours())}:${pad(t.getUTCMinutes())} น.`;
}

// รหัสสถานะของไปรษณีย์ไทย อ้างอิงจากที่ API คืนมาจริง ไม่ใช่การเดา
//   1xx  รับฝาก                      103 รับฝากสิ่งของ
//   2xx  ระหว่างขนส่ง                201 ออกจากที่ทำการ · 206 ถึงที่ทำการปลายทาง · 211 เข้าศูนย์คัดแยก
//   3xx  อยู่ระหว่างการนำจ่าย        301 — ของอยู่กับบุรุษไปรษณีย์ ยังไม่ถึงมือผู้รับ
//   5xx  นำจ่ายสำเร็จ                501
//
// เดิมโค้ดนี้ตีว่า 2xx = ออกไปนำจ่าย และ 3xx = สำเร็จ ซึ่งผิดทั้งคู่
// ผลคือลูกค้าได้ข้อความว่าของถึงแล้วตั้งแต่ตอนพัสดุยังอยู่บนรถ
// แล้วระบบก็เลิกติดตามต่อ ทำให้ไม่มีใครได้แจ้ง "นำจ่ายสำเร็จ" ของจริงเลย
const DELIVERED_CODE = 500;

// LINE รับ carousel ได้สูงสุด 12 ใบ ส่งเกินนี้คือข้อความตีกลับทั้งก้อน
const CAROUSEL_MAX = 12;

// กด "พัสดุของฉัน" แล้วไม่มีของที่กำลังเดินทาง บอกกล่องล่าสุดที่ถึงภายในกี่วัน
// นานกว่านี้ลูกค้ามักกดเพราะรอบิลใหม่ ไม่ได้ถามถึงกล่องเก่า
const LAST_DELIVERED_DAYS = 7;

/** ถึงมือผู้รับแล้วจริง ๆ — ไม่ใช่แค่ออกไปส่ง */
function isDelivered(status) {
  const code = parseInt(status);
  return Number.isFinite(code) && code >= DELIVERED_CODE;
}

function getStatusStep(statusCode) {
  const code = parseInt(statusCode);
  if (!Number.isFinite(code)) return 1;
  if (code >= DELIVERED_CODE) return 4;
  // 4xx เป็นกลุ่มนำจ่ายไม่สำเร็จ/ตีกลับ ยังนับอยู่ขั้นนำจ่าย และยังต้องติดตามต่อ
  if (code >= 300) return 3;
  if (code >= 200) return 2;
  return 1;
}

function stepColor(current, step) {
  return current >= step ? '#E31837' : '#CCCCCC';
}

/**
 * การ์ดพัสดุหนึ่งใบ
 *
 * compact = ใบที่เอาไปเรียงใน carousel ตอนมีหลายชิ้น
 * ตัดประวัติการเคลื่อนไหวออก ไม่งั้นแต่ละใบสูงไม่เท่ากันจนปัดดูลำบาก
 * อยากดูประวัติเต็ม ส่งเลขพัสดุนั้นมาได้ ยังทำงานเหมือนเดิม
 */
function buildParcelBubble(trackingNumber, items, compact = false) {
  if (!items || items.length === 0) return null;

  const sorted = [...items].reverse();
  const latest = sorted[0];
  const currentStep = getStatusStep(latest.status);

  const steps = [
    { label: 'รับเข้าระบบ', step: 1 },
    { label: 'ระหว่างขนส่ง', step: 2 },
    { label: 'ออกไปนำจ่าย', step: 3 },
    { label: 'นำจ่ายสำเร็จ', step: 4 },
  ];

  const stepBoxes = steps.map((s) => ({
    type: 'box',
    layout: 'vertical',
    alignItems: 'center',
    flex: 1,
    contents: [
      {
        type: 'box',
        layout: 'vertical',
        width: '28px',
        height: '28px',
        cornerRadius: '14px',
        backgroundColor: stepColor(currentStep, s.step),
        justifyContent: 'center',
        alignItems: 'center',
        contents: [
          {
            type: 'text',
            text: currentStep >= s.step ? '✓' : `${s.step}`,
            color: '#FFFFFF',
            size: 'xs',
            weight: 'bold',
            align: 'center',
          },
        ],
      },
      {
        type: 'text',
        text: s.label,
        size: 'xxs',
        color: currentStep >= s.step ? '#E31837' : '#AAAAAA',
        align: 'center',
        wrap: true,
        margin: 'sm',
      },
    ],
  }));

  const timelineRows = sorted.slice(0, 8).map((item, i) => ({
    type: 'box',
    layout: 'horizontal',
    spacing: 'md',
    paddingBottom: 'md',
    contents: [
      {
        type: 'box',
        layout: 'vertical',
        alignItems: 'center',
        width: '24px',
        contents: [
          {
            type: 'box',
            layout: 'vertical',
            width: '12px',
            height: '12px',
            cornerRadius: '6px',
            backgroundColor: i === 0 ? '#E31837' : '#CCCCCC',
            contents: [],
          },
          ...(i < sorted.slice(0, 8).length - 1
            ? [{
                type: 'box',
                layout: 'vertical',
                width: '2px',
                flex: 1,
                backgroundColor: '#DDDDDD',
                contents: [],
              }]
            : []),
        ],
      },
      {
        type: 'box',
        layout: 'vertical',
        flex: 1,
        contents: [
          {
            type: 'text',
            text: item.status_detail || item.status_description || '-',
            size: 'sm',
            color: i === 0 ? '#111111' : '#555555',
            weight: i === 0 ? 'bold' : 'regular',
            wrap: true,
          },
          {
            type: 'text',
            text: formatDate(item.status_date),
            size: 'xxs',
            color: '#AAAAAA',
            margin: 'xs',
          },
        ],
      },
    ],
  }));

  return {
    type: 'bubble',
    size: compact ? 'mega' : 'giga',
      header: {
        type: 'box',
        layout: 'vertical',
        backgroundColor: '#E31837',
        paddingAll: 'lg',
        contents: [
          {
            type: 'text',
            text: '📦 ติดตามพัสดุไปรษณีย์ไทย',
            color: '#FFFFFF',
            weight: 'bold',
            size: 'md',
          },
          {
            type: 'text',
            text: trackingNumber,
            color: '#FFCCCC',
            size: 'sm',
            margin: 'xs',
          },
        ],
      },
      body: {
        type: 'box',
        layout: 'vertical',
        paddingAll: 'lg',
        spacing: 'lg',
        contents: [
          {
            type: 'box',
            layout: 'horizontal',
            contents: stepBoxes,
          },
          { type: 'separator' },
          {
            type: 'box',
            layout: 'vertical',
            spacing: 'xs',
            contents: [
              {
                type: 'box',
                layout: 'horizontal',
                contents: [
                  { type: 'text', text: 'สถานะ', size: 'sm', color: '#888888', flex: 2 },
                  { type: 'text', text: latest.status_description || '-', size: 'sm', color: '#111111', flex: 5, weight: 'bold', wrap: true },
                ],
              },
              {
                type: 'box',
                layout: 'horizontal',
                contents: [
                  { type: 'text', text: 'สถานที่', size: 'sm', color: '#888888', flex: 2 },
                  { type: 'text', text: latest.location || '-', size: 'sm', color: '#111111', flex: 5, wrap: true },
                ],
              },
              {
                type: 'box',
                layout: 'horizontal',
                contents: [
                  { type: 'text', text: 'เวลา', size: 'sm', color: '#888888', flex: 2 },
                  { type: 'text', text: formatDate(latest.status_date), size: 'sm', color: '#111111', flex: 5, wrap: true },
                ],
              },
              ...(latest.receiver_name ? [{
                type: 'box',
                layout: 'horizontal',
                contents: [
                  { type: 'text', text: 'ผู้รับ', size: 'sm', color: '#888888', flex: 2 },
                  { type: 'text', text: latest.receiver_name, size: 'sm', color: '#111111', flex: 5, wrap: true },
                ],
              }] : []),
              ...(latest.delivery_officer_name ? [{
                type: 'box',
                layout: 'horizontal',
                contents: [
                  { type: 'text', text: 'บุรุษไปรษณีย์', size: 'sm', color: '#888888', flex: 2 },
                  { type: 'text', text: latest.delivery_officer_name, size: 'sm', color: '#111111', flex: 5, wrap: true },
                ],
              }] : []),
            ],
          },
          ...(compact
            ? []
            : [
                { type: 'separator' },
                {
                  type: 'text',
                  text: 'ประวัติการเคลื่อนไหว',
                  weight: 'bold',
                  size: 'sm',
                  color: '#333333',
                },
                {
                  type: 'box',
                  layout: 'vertical',
                  contents: timelineRows,
                },
              ]),
        ],
      },
    // ใบในชุดตัดประวัติออกไป ต้องมีทางกลับไปดูให้ได้ในกดเดียว
    // ไม่งั้นลูกค้าต้องก๊อปเลขพัสดุออกจากการ์ดไปพิมพ์เอง ซึ่งคือปัญหาเดิมที่เพิ่งแก้ไป
    ...(compact
      ? {
          footer: {
            type: 'box',
            layout: 'vertical',
            paddingAll: 'md',
            contents: [
              {
                type: 'button',
                style: 'secondary',
                height: 'sm',
                action: {
                  type: 'postback',
                  label: 'ดูประวัติทั้งหมด',
                  data: `detail:${trackingNumber}`,
                  displayText: `ดูประวัติ ${trackingNumber}`,
                },
              },
            ],
          },
        }
      : {}),
  };
}

/** ห่อการ์ดใบเดียวให้เป็นข้อความพร้อมส่ง */
function buildFlexMessage(trackingNumber, items) {
  const bubble = buildParcelBubble(trackingNumber, items);
  if (!bubble) return { type: 'text', text: `ไม่พบข้อมูลพัสดุหมายเลข ${trackingNumber}` };

  const latest = [...items].reverse()[0];
  return {
    type: 'flex',
    altText: `พัสดุ ${trackingNumber}: ${latest.status_description || latest.status}`,
    contents: bubble,
  };
}

// โควต้าข้อความที่เหลือเดือนนี้ ให้หน้าแอดมินมาถาม
//
// เพดานคือ 300 ข้อความ/เดือน และร้านเคยใช้หมดมาแล้วจริงในเดือนกันยายน
// ตอนนั้นมี 14 ข้อความส่งไม่ออกโดยไม่มีอะไรเตือนล่วงหน้า ร้านรู้ตัวตอนลูกค้าทักถาม
//
// token ของ LINE อยู่ฝั่งนี้เท่านั้น หน้าแอดมินยิงตรงไปที่ LINE เองไม่ได้
// cache ไว้ 5 นาที เปิดหน้าตั้งค่าบ่อย ๆ จะได้ไม่ยิง LINE ทุกครั้ง
let quotaCache = null;
let quotaCachedAt = 0;

// หน้าแอดมินอยู่คนละโดเมน ต้องเปิด CORS ให้เฉพาะ endpoint นี้
app.use('/quota', (req, res, next) => {
  res.set('Access-Control-Allow-Origin', '*');
  next();
});

app.get('/quota', async (req, res) => {
  if (quotaCache && Date.now() - quotaCachedAt < 5 * 60 * 1000) {
    return res.json({ ...quotaCache, cached: true });
  }

  try {
    const [quota, used] = await Promise.all([
      client.getMessageQuota(),
      client.getMessageQuotaConsumption(),
    ]);

    // ฝั่งไปรษณีย์อ่านจากฐานข้อมูล ไม่ได้ยิงถาม — การถามเองก็กินโควต้าที่กำลังจะนับ
    //
    // ปล่อยให้ล้มแยกกันได้ ไปรษณีย์อ่านไม่ขึ้นไม่ควรทำให้ตัวเลข LINE หายไปด้วย
    // หน้าร้านแสดงมิเตอร์สองอัน ขาดอันไหนก็ยังมีอีกอันให้ดู
    let thaipost = null;
    try {
      const rows = await store.getThaipostUsage(14);
      const todayRow = rows.find((r) => r.day === store.thaiDay());
      thaipost = {
        // 1,000 เลข/วัน/บัญชี — ตายตัวตามที่ไปรษณีย์กำหนด เว้นแต่คำตอบจะบอกมาเอง
        limit: PER_TOKEN_DAILY_BARCODES * Math.max(THAIPOST_TOKENS, 1),
        // นับจากเลขที่เรายิงไปเอง ไม่ใช่ reported ที่ไปรษณีย์ตอบมา
        //
        // reported คือตัวนับของบัญชีที่ตอบคำขอล่าสุด "บัญชีเดียว" พอมีสองบัญชีสลับกันยิง
        // ตัวเลขจึงต่ำกว่าของจริงเกือบครึ่ง (8 ธ.ค. ยิงจริง 155 เลข แต่ reported บอก 67)
        // ขณะที่ limit ข้างบนเป็นเพดานรวมของทั้งสองบัญชี มิเตอร์จึงอ่านว่าเหลือเยอะกว่าความจริง
        // ซึ่งเป็นสิ่งเดียวที่มิเตอร์นี้ต้องไม่ทำ
        used: todayRow?.barcodes ?? 0,
        // ตัวนับฝั่งไปรษณีย์ไว้เทียบว่าของเราเพี้ยนไปไหม — เป็นของบัญชีเดียว อ่านเดี่ยว ๆ ไม่ได้
        reportedLatestAccount: todayRow?.reported ?? null,
        tokens: THAIPOST_TOKENS,
        history: rows.map((r) => ({ day: r.day, barcodes: r.barcodes, requests: r.requests })),
      };
    } catch (err) {
      console.error('[QUOTA] ไปรษณีย์:', err.message);
    }

    quotaCache = {
      // ชื่อเดิมสองช่องนี้คือ LINE — หน้าตั้งค่าที่ขึ้นอยู่แล้วอ่านตรงนี้
      // เปลี่ยนรูปร่างเมื่อไหร่ มิเตอร์ที่ร้านใช้อยู่ดับทันทีจนกว่าจะ deploy หน้าเว็บตาม
      limit: quota.type === 'limited' ? quota.value : null, // null = ไม่จำกัด (แพ็กเกจเสียเงิน)
      used: used.totalUsage,
      thaipost,
    };
    quotaCachedAt = Date.now();
    res.json(quotaCache);
  } catch (err) {
    console.error('[QUOTA]', err.message);
    res.status(502).json({ error: 'ดึงโควต้าจาก LINE ไม่สำเร็จ' });
  }
});

// Health check endpoint สำหรับ ping ตัวเอง
// เช็กว่าโค้ดที่รันอยู่คือคอมมิตไหน — ping เฉย ๆ บอกได้แค่ว่าเซิร์ฟเวอร์ไม่ตาย
// แต่ไม่บอกว่า deploy ใหม่ขึ้นหรือยัง ที่ผ่านมาต้องเดาเอาทุกครั้ง
// RENDER_GIT_COMMIT เป็นตัวแปรที่ Render ใส่ให้เอง
app.get('/ping', (req, res) =>
  res.send(`pong ${(process.env.RENDER_GIT_COMMIT || 'local').slice(0, 7)}`)
);

// Ping ตัวเองทุก 10 นาที ป้องกัน Render sleep
cron.schedule('*/10 * * * *', async () => {
  const url = process.env.RENDER_EXTERNAL_URL;
  if (url) {
    try {
      await axios.get(`${url}/ping`);
      console.log('[PING] Server kept alive');
    } catch (e) {
      console.error('[PING] Failed:', e.message);
    }
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
