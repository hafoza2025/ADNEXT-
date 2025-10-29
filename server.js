const { default: makeWASocket, DisconnectReason, useMultiFileAuthState, fetchLatestBaileysVersion } = require('@whiskeysockets/baileys');
const express = require('express');
const multer = require('multer');
const QRCode = require('qrcode');
const fs = require('fs');

const app = express();
const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 50 * 1024 * 1024 }
});

let sock;
let isReady = false;
let isStable = false;
let qrCodeData = null;
let connectedPhone = null;
let connectionStartTime = null;

app.use(express.json());
app.use(express.static('.'));

// Connect to WhatsApp
async function connectToWhatsApp() {
    const { state, saveCreds } = await useMultiFileAuthState('auth_info');
    const { version } = await fetchLatestBaileysVersion();

    sock = makeWASocket({
        auth: state,
        version: version,
        printQRInTerminal: false
    });

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
            console.log('[SYSTEM] QR Code generated');
            try {
                qrCodeData = await QRCode.toDataURL(qr);
            } catch (err) {
                console.error('[ERROR] QR generation failed:', err);
            }
        }

        if (connection === 'close') {
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

            console.log('[DISCONNECTED]', lastDisconnect?.error?.message || 'Unknown');

            isReady = false;
            isStable = false;

            if (statusCode === 401 || statusCode === 405) {
                console.log('[WARNING] Device removed - Manual reconnection required');
            } else if (shouldReconnect) {
                console.log('[RECONNECTING] Attempting to reconnect...');
                setTimeout(connectToWhatsApp, 5000);
            }
        } else if (connection === 'open') {
            console.log('[CONNECTED] Connection established');
            isReady = true;
            qrCodeData = null;

            // Get phone number
            if (sock.user) {
                connectedPhone = sock.user.id.split(':')[0];
                console.log('[DEVICE] Phone:', connectedPhone);
            }

            // Wait for stability
            console.log('[STABILIZING] Waiting for connection to stabilize...');
            setTimeout(() => {
                if (isReady && sock && sock.user) {
                    isStable = true;
                    connectionStartTime = Date.now();
                    console.log('[STABLE] Connection fully operational');
                }
            }, 5000);
        }
    });

    sock.ev.on('creds.update', saveCreds);
}

// Test Connection
app.get('/test-connection', async (req, res) => {
    if (!isReady || !isStable) {
        return res.json({
            success: false,
            error: 'Connection not stable'
        });
    }

    const startTime = Date.now();

    try {
        // Simple ping test
        await sock.sendPresenceUpdate('available');
        const latency = Date.now() - startTime;

        res.json({
            success: true,
            latency: latency,
            status: 'stable'
        });
    } catch (error) {
        res.json({
            success: false,
            error: error.message
        });
    }
});

// Reconnect
app.post('/reconnect', async (req, res) => {
    try {
        console.log('[SYSTEM] Reconnection initiated');

        if (sock) {
            try {
                await sock.logout();
            } catch (e) {
                console.log('[WARNING] Logout failed, continuing...');
            }
        }

        if (fs.existsSync('auth_info')) {
            fs.rmSync('auth_info', { recursive: true, force: true });
            console.log('[SYSTEM] Session data cleared');
        }

        isReady = false;
        isStable = false;
        qrCodeData = null;

        setTimeout(connectToWhatsApp, 1000);

        res.json({ success: true });
    } catch (error) {
        console.error('[ERROR] Reconnection failed:', error);
        res.json({ success: false, error: error.message });
    }
});

// Send Messages
app.post('/send', upload.array('media', 10), async (req, res) => {
    if (!isReady || !isStable) {
        return res.json({
            success: false,
            error: 'System not ready - Connection unstable'
        });
    }

    const contacts = JSON.parse(req.body.contacts);
    const message = req.body.message;
    const delay = parseInt(req.body.delay);
    const mediaFiles = req.files || [];

    let sent = 0, failed = 0;

    console.log('\n[CAMPAIGN] Starting...');
    console.log('[TARGETS] ' + contacts.length + ' contacts');
    console.log('[MEDIA] ' + mediaFiles.length + ' files');

    try {
        for (let i = 0; i < contacts.length; i++) {
            const contact = contacts[i];
            const personalizedMsg = message
                .replace(/{name}/g, contact.firstName)
                .replace(/{fullname}/g, contact.fullName)
                .replace(/{address}/g, contact.address || '');

            const jid = contact.phone + '@s.whatsapp.net';

            try {
                // Send text
                await sock.sendMessage(jid, { text: personalizedMsg });

                // Send media
                for (const file of mediaFiles) {
                    const mimeType = file.mimetype;

                    if (mimeType.startsWith('image/')) {
                        await sock.sendMessage(jid, {
                            image: file.buffer,
                            caption: ''
                        });
                    } else if (mimeType.startsWith('video/')) {
                        await sock.sendMessage(jid, {
                            video: file.buffer,
                            caption: ''
                        });
                    } else if (mimeType === 'application/pdf') {
                        await sock.sendMessage(jid, {
                            document: file.buffer,
                            mimetype: 'application/pdf',
                            fileName: file.originalname
                        });
                    }
                }

                sent++;
                console.log('[✓]', (i + 1) + '/' + contacts.length, contact.fullName);
            } catch (err) {
                failed++;
                console.log('[✗]', (i + 1) + '/' + contacts.length, contact.fullName, ':', err.message);
            }

            if (i < contacts.length - 1) {
                await new Promise(resolve => setTimeout(resolve, delay * 1000));
            }
        }

        console.log('\n[RESULTS]');
        console.log('[SUCCESS] ' + sent);
        console.log('[FAILED] ' + failed);

        res.json({ success: true, sent, failed });
    } catch (error) {
        console.error('[ERROR]', error);
        res.json({ success: false, error: error.message });
    }
});

// Status
app.get('/status', (req, res) => {
    const uptime = connectionStartTime ? Math.floor((Date.now() - connectionStartTime) / 1000) : 0;

    res.json({
        ready: isReady,
        stable: isStable,
        qr: qrCodeData,
        phone: connectedPhone,
        uptime: uptime
    });
});

// Start Server
const PORT = 3000;
app.listen(PORT, () => {
    console.log('═════════════════════════════════════════════════════════');
    console.log('💀 WHATSAPP HACKER TERMINAL v3.0');
    console.log('🌐 SERVER: http://localhost:' + PORT);
    console.log('═════════════════════════════════════════════════════════');
    connectToWhatsApp();
});
