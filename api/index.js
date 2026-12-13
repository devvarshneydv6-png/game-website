require('dotenv').config();
const express = require('express');
const cors = require('cors');
const nodemailer = require('nodemailer');
const crypto = require('crypto');
const db = require('./database');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());
app.set('trust proxy', 1); // For Vercel proxy headers

const ADMIN_PASS = process.env.ADMIN_PASS || "nindo2026";
const SENDER_NAME = process.env.EMAIL_FROM_NAME || "Dev Varshney";

function isCustomSmtp() {
    return Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
}

function getFromEmail() {
    if (isCustomSmtp()) {
        return process.env.SMTP_FROM || process.env.SMTP_USER;
    }
    return process.env.EMAIL_USER || '';
}

// Helper: Setup Nodemailer Transporter (Custom SMTP if configured, else Gmail)
function getTransporter() {
    if (isCustomSmtp()) {
        const port = Number(process.env.SMTP_PORT || 587);
        return nodemailer.createTransport({
            host: process.env.SMTP_HOST,
            port,
            secure: port === 465,
            auth: {
                user: process.env.SMTP_USER,
                pass: process.env.SMTP_PASS
            }
        });
    }

    const emailUser = process.env.EMAIL_USER || '';
    const emailPass = process.env.EMAIL_PASS || '';
    if (!emailUser || !emailPass) return null;

    return nodemailer.createTransport({
        service: 'gmail',
        auth: { user: emailUser, pass: emailPass }
    });
}

function extractFriendlyName(email) {
    const local = String(email || '').split('@')[0] || '';
    const cleaned = local.replace(/[0-9_.-]+/g, ' ').trim().split(/\s+/)[0] || '';
    if (cleaned.length >= 2) {
        return cleaned.charAt(0).toUpperCase() + cleaned.slice(1).toLowerCase();
    }
    return 'Ninja';
}

function getBaseUrl(req) {
    const host = req.get('host') || 'localhost:3000';
    const proto = req.protocol || 'https';
    return `${proto}://${host}`;
}

function escapeHtml(str) {
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function createUnsubscribeToken(email) {
    const secret = `${ADMIN_PASS}:${process.env.EMAIL_PASS || 'nindo-secret'}`;
    return crypto.createHmac('sha256', secret).update(email.toLowerCase()).digest('hex');
}

function verifyUnsubscribeToken(email, token) {
    if (!email || !token) return false;
    const expected = createUnsubscribeToken(email);
    const bufA = Buffer.from(expected, 'utf8');
    const bufB = Buffer.from(String(token), 'utf8');
    return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

function buildUnsubscribeUrl(baseUrl, email) {
    const sig = createUnsubscribeToken(email);
    return `${baseUrl}/api/unsubscribe?email=${encodeURIComponent(email)}&sig=${sig}`;
}

function buildBroadcastMailOptions({ to, subject, message, baseUrl }) {
    const fromEmail = getFromEmail();
    const unsubUrl = buildUnsubscribeUrl(baseUrl, to);
    const friendlyName = extractFriendlyName(to);
    const safeHtmlBody = escapeHtml(message).replace(/\r?\n/g, '<br>');

    const options = {
        from: `"${SENDER_NAME}" <${fromEmail}>`,
        to,
        replyTo: fromEmail,
        subject,
        text: `Hey ${friendlyName},\n\n${message}\n\nBest regards,\nDev Varshney\nNINDO: The Lost Scroll\n\n---\nSent to ${to}. Don't want updates? Opt out here: ${unsubUrl}`,
        html: `
            <div style="font-family: Arial, Helvetica, sans-serif; font-size: 15px; color: #222222; line-height: 1.65;">
                <p style="margin: 0 0 14px 0;">Hey ${escapeHtml(friendlyName)},</p>
                <div style="margin: 0 0 18px 0;">${safeHtmlBody}</div>
                <p style="margin: 18px 0 8px 0; color: #444444;">
                    Best regards,<br>
                    <strong>Dev Varshney</strong><br>
                    NINDO: The Lost Scroll
                </p>
                <p style="margin: 18px 0 0 0; font-size: 12px; color: #888888;">
                    Sent to ${escapeHtml(to)} &middot; <a href="${unsubUrl}" style="color: #888888;">Opt out of updates</a>
                </p>
            </div>
        `
    };

    // Only attach RFC 8058 List-Unsubscribe headers when using an aligned custom domain SMTP.
    // On consumer @gmail.com SMTP, attaching mismatched vercel.app List-Unsubscribe headers flags bulk spam.
    if (isCustomSmtp()) {
        options.headers = {
            'List-Unsubscribe': `<${unsubUrl}>`,
            'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click'
        };
    }

    return options;
}

// API: Subscribe Email (Double Opt-In)
app.post('/api/subscribe', (req, res) => {
    const rawEmail = req.body && req.body.email;
    const email = typeof rawEmail === 'string' ? rawEmail.trim().toLowerCase() : '';
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ error: 'Please enter a valid email address.' });
    }

    const token = crypto.randomBytes(20).toString('hex');
    
    db.query("INSERT INTO subscribers (email, is_verified, verify_token) VALUES ($1, false, $2)", [email, token], (err, result) => {
        if (err) {
            if (err.code === '23505') { // Postgres unique constraint violation
                return res.status(400).json({ error: 'This email is already subscribed!' });
            }
            console.error("DB Insert Error:", err);
            return res.status(500).json({ error: 'Database error' });
        }
        
        // Send Verification Email
        const transporter = getTransporter();
        if (!transporter) {
            return res.status(500).json({ error: 'Server configuration error: Email credentials missing.' });
        }

        const fromEmail = getFromEmail();
        const verifyLink = `${getBaseUrl(req)}/api/verify?token=${token}`;
        const mailOptions = {
            from: `"${SENDER_NAME}" <${fromEmail}>`,
            to: email,
            replyTo: fromEmail,
            subject: 'Verify your email for NINDO: The Lost Scroll',
            text: `Welcome to the Shadows!\n\nThank you for your interest in NINDO: The Lost Scroll. To receive developer logs and game updates, please verify your email address using this link:\n\n${verifyLink}\n\nIf you did not request this subscription, you can safely ignore this email.\n\nBest regards,\nDev Varshney`,
            html: `
                <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #222; line-height: 1.6; background: #ffffff; border: 1px solid #eaeaea; border-radius: 8px; padding: 25px;">
                    <div style="text-align: center; border-bottom: 2px solid #f09b00; padding-bottom: 15px; margin-bottom: 20px;">
                        <h2 style="color: #f09b00; margin: 0; font-size: 24px;">NINDO: The Lost Scroll</h2>
                    </div>
                    <p>Welcome to the Shadows!</p>
                    <p>Thank you for subscribing to <strong>NINDO: The Lost Scroll</strong>. Please confirm your email address so we can send you game updates and new level announcements:</p>
                    <div style="text-align: center; margin: 30px 0;">
                        <a href="${verifyLink}" style="padding: 12px 28px; background: #f09b00; color: #ffffff; text-decoration: none; border-radius: 6px; display: inline-block; font-weight: bold; font-size: 16px;">Verify Email Address</a>
                    </div>
                    <p style="font-size: 0.9em; color: #666;">If the button above does not work, copy and paste this link into your browser:<br>
                    <a href="${verifyLink}" style="color: #0066cc; word-break: break-all;">${verifyLink}</a></p>
                    <hr style="border: none; border-top: 1px solid #eee; margin: 25px 0;">
                    <p style="font-size: 0.8em; color: #888; margin: 0;">If you did not request this email, please ignore it. No further emails will be sent.</p>
                </div>
            `
        };

        transporter.sendMail(mailOptions, (err, info) => {
            if (err) {
                console.error("Nodemailer error:", err);
                return res.status(500).json({ error: 'Failed to send verification email. Error: ' + err.message });
            }
            res.status(200).json({ message: 'Verification email sent! Please check your inbox to confirm.' });
        });
    });
});

// API: Verify Email Route (Clicked from Email)
app.get('/api/verify', (req, res) => {
    const { token } = req.query;
    if (!token) return res.status(400).send('Invalid token.');

    db.query("SELECT id FROM subscribers WHERE verify_token = $1", [token], (err, result) => {
        if (err) return res.status(500).send('Database error.');
        if (result.rows.length === 0) return res.status(400).send('Invalid or expired verification link.');

        const row = result.rows[0];
        db.query("UPDATE subscribers SET is_verified = true, verify_token = NULL WHERE id = $1", [row.id], (err) => {
            if (err) return res.status(500).send('Database error.');
            
            // Send a nice HTML response
            res.send(`
                <html>
                <body style="background: #111; color: white; font-family: sans-serif; text-align: center; padding-top: 50px;">
                    <h1 style="color: #f09b00;">Email Verified!</h1>
                    <p>You have successfully joined the Nindo Shadows.</p>
                    <p>You can now close this tab and return to the website.</p>
                </body>
                </html>
            `);
        });
    });
});

// API: Unsubscribe Route (GET link & POST RFC 8058 One-Click)
function handleUnsubscribe(req, res) {
    const email = typeof req.query.email === 'string' ? req.query.email.trim().toLowerCase() : '';
    const sig = req.query.sig;

    if (!verifyUnsubscribeToken(email, sig)) {
        return res.status(400).send('Invalid unsubscribe link.');
    }

    db.query("DELETE FROM subscribers WHERE LOWER(email) = $1", [email], (err) => {
        if (err) return res.status(500).send('Database error.');
        if (req.method === 'POST') {
            return res.status(200).send('Unsubscribed');
        }
        res.send(`
            <html>
            <body style="background: #111; color: white; font-family: sans-serif; text-align: center; padding-top: 50px;">
                <h1 style="color: #f09b00;">Unsubscribed</h1>
                <p>${escapeHtml(email)} has been removed from NINDO email updates.</p>
            </body>
            </html>
        `);
    });
}
app.get('/api/unsubscribe', handleUnsubscribe);
app.post('/api/unsubscribe', handleUnsubscribe);

// API: Get all subscribers
app.post('/api/subscribers', (req, res) => {
    const { password } = req.body;
    if (password !== ADMIN_PASS) return res.status(401).json({ error: 'Unauthorized' });

    db.query("SELECT * FROM subscribers ORDER BY date_subscribed DESC", [], (err, result) => {
        if (err) return res.status(500).json({ error: 'Database error' });
        res.status(200).json(result.rows);
    });
});

// API: Delete a subscriber
app.post('/api/delete', (req, res) => {
    const { password, id } = req.body;
    if (password !== ADMIN_PASS) return res.status(401).json({ error: 'Unauthorized' });
    if (!id) return res.status(400).json({ error: 'Subscriber ID is required' });

    db.query("DELETE FROM subscribers WHERE id = $1", [id], (err, result) => {
        if (err) return res.status(500).json({ error: 'Database error' });
        res.status(200).json({ message: 'Subscriber deleted successfully!' });
    });
});

// API: Send Test Broadcast Email (To Admin or Specified Test Address)
app.post('/api/test-broadcast', async (req, res) => {
    const { password, subject, message, testEmail } = req.body;
    if (password !== ADMIN_PASS) return res.status(401).json({ error: 'Unauthorized' });
    if (!subject || !message) return res.status(400).json({ error: 'Subject and message required' });

    const recipient = (typeof testEmail === 'string' && testEmail.trim()) ? testEmail.trim() : getFromEmail();
    if (!recipient) return res.status(400).json({ error: 'No recipient email available.' });

    const transporter = getTransporter();
    if (!transporter) {
        return res.status(500).json({ error: 'Email configuration missing.' });
    }

    try {
        const mailOptions = buildBroadcastMailOptions({
            to: recipient,
            subject,
            message,
            baseUrl: getBaseUrl(req)
        });
        await transporter.sendMail(mailOptions);
        res.status(200).json({ message: `Test email sent to ${recipient}! Check Inbox.` });
    } catch (error) {
        console.error("Test email error:", error);
        res.status(500).json({ error: 'Failed to send test email: ' + error.message });
    }
});

// API: Send Broadcast Email (Verified Only)
app.post('/api/broadcast', async (req, res) => {
    const { password, subject, message } = req.body;
    if (password !== ADMIN_PASS) return res.status(401).json({ error: 'Unauthorized' });
    if (!subject || !message) return res.status(400).json({ error: 'Subject and message required' });

    try {
        const result = await db.query("SELECT email FROM subscribers WHERE is_verified = true");
        const emails = [...new Set(
            result.rows
                .map(r => (typeof r.email === 'string' ? r.email.trim().toLowerCase() : ''))
                .filter(e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e))
        )];

        if (emails.length === 0) return res.status(400).json({ error: 'No verified subscribers found!' });

        const baseUrl = getBaseUrl(req);
        let sentCount = 0;
        const failedEmails = [];

        // Keep total runtime safely under Vercel 60s maxDuration while pacing Gmail sends
        const baseDelayMs = emails.length <= 12 ? 2200 : Math.max(400, Math.floor(42000 / emails.length));

        // Send each personalized email over a fresh SMTP session (matching /api/subscribe)
        // to avoid Gmail pooled-burst & duplicate-hash spam detection.
        for (let i = 0; i < emails.length; i++) {
            const userEmail = emails[i];
            const transporter = getTransporter();
            if (!transporter) {
                return res.status(500).json({ error: 'Email configuration missing.' });
            }

            const mailOptions = buildBroadcastMailOptions({
                to: userEmail,
                subject,
                message,
                baseUrl
            });

            try {
                await transporter.sendMail(mailOptions);
                sentCount++;
            } catch (error) {
                console.error("Error sending to " + userEmail, error);
                failedEmails.push(userEmail);
            } finally {
                if (typeof transporter.close === 'function') transporter.close();
            }

            if (i < emails.length - 1) {
                const jitter = Math.floor(Math.random() * 700);
                await new Promise(resolve => setTimeout(resolve, baseDelayMs + jitter));
            }
        }

        res.status(200).json({
            message: `Broadcast sent individually to ${sentCount}/${emails.length} verified subscribers!`,
            sentCount,
            failedCount: failedEmails.length
        });
    } catch (err) {
        console.error("Broadcast DB/Server error:", err);
        res.status(500).json({ error: 'Database or server error during broadcast.' });
    }
});

function formatSizeMB(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return null;
    const mb = bytes / (1024 * 1024);
    return `${mb.toFixed(1).replace(/\.0$/, '')} MB`;
}

// API: Auto-verify GitHub Release binary sizes for Windows & Android buttons
app.get('/api/release-info', async (req, res) => {
    const assets = {};

    try {
        const ghRes = await fetch('https://api.github.com/repos/devvarshneydv6-png/game-website/releases', {
            headers: {
                'User-Agent': 'nindo-game-website',
                'Accept': 'application/vnd.github+json'
            },
            signal: AbortSignal.timeout(5000)
        });

        if (ghRes.ok) {
            const releases = await ghRes.json();
            if (Array.isArray(releases)) {
                for (const release of releases) {
                    if (!Array.isArray(release.assets)) continue;
                    for (const asset of release.assets) {
                        if (!asset.name || assets[asset.name]) continue;
                        assets[asset.name] = {
                            bytes: asset.size,
                            sizeText: formatSizeMB(asset.size),
                            downloadUrl: asset.browser_download_url,
                            tag: release.tag_name,
                            updatedAt: asset.updated_at
                        };
                    }
                }
            }
        }

        // Optional HEAD verification for specific repo URLs passed via ?urls=url1,url2
        const urlsParam = typeof req.query.urls === 'string' ? req.query.urls.split(',').slice(0, 4) : [];
        for (const rawUrl of urlsParam) {
            const url = rawUrl.trim();
            if (!url.startsWith('https://github.com/devvarshneydv6-png/')) continue;
            const fileName = url.split('/').pop().split('?')[0];
            if (!fileName || assets[fileName]) continue;
            try {
                const headRes = await fetch(url, {
                    method: 'HEAD',
                    redirect: 'follow',
                    headers: { 'User-Agent': 'nindo-game-website' },
                    signal: AbortSignal.timeout(5000)
                });
                const len = Number(headRes.headers.get('content-length'));
                if (Number.isFinite(len) && len > 0) {
                    assets[fileName] = {
                        bytes: len,
                        sizeText: formatSizeMB(len),
                        downloadUrl: url
                    };
                }
            } catch (_) {
                // Ignore individual HEAD failure
            }
        }

        res.set('Cache-Control', 'public, s-maxage=300, stale-while-revalidate=600');
        res.status(200).json({ assets });
    } catch (error) {
        console.error('Release info lookup error:', error.message);
        res.status(502).json({ error: 'Unable to verify release sizes right now.', assets });
    }
});

module.exports = app;
