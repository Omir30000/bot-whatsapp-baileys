import express from 'express';
import cors from 'cors';
import QRCode from 'qrcode';
import makeWASocket, { useMultiFileAuthState, DisconnectReason, fetchLatestWaWebVersion } from '@whiskeysockets/baileys';
import { useMySQLAuthState } from './dbAuthState.js';

const app = express();
app.use(express.json());
app.use(cors());

let sock;
let currentQrBase64 = null;
let isConnected = false;
let reconnecting = false;
let lastStatusCode = null;
let lastError = null;
let lastConnectionUpdate = null;

async function connectToWhatsApp() {
    const useDb = process.env.MYSQL_HOST && process.env.MYSQL_USER && process.env.MYSQL_DATABASE;
    const { state, saveCreds } = useDb
        ? await useMySQLAuthState(process.env.WA_SESSION || 'default')
        : await useMultiFileAuthState('auth_info');
    console.log(useDb ? 'Usando auth no MySQL' : 'Usando auth em arquivo local');
    const { version } = await fetchLatestWaWebVersion().catch(() => ({ version: undefined }));

    if (sock) {
        try { sock.ev.removeAllListeners(); sock.end(undefined); } catch {}
    }

    sock = makeWASocket({
        auth: state,
        version,
        printQRInTerminal: false,
        browser: ['Ubuntu', 'Chrome', '22.04.4']
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;
        lastConnectionUpdate = new Date().toISOString();

        if (qr) {
            currentQrBase64 = await QRCode.toDataURL(qr);
            isConnected = false;
            lastStatusCode = 'qr';
            lastError = null;
            console.log('Novo QR Code gerado.');
        }

        if (connection === 'open') {
            console.log('WhatsApp conectado com sucesso!');
            isConnected = true;
            currentQrBase64 = null;
            lastStatusCode = 200;
            lastError = null;
        }

        if (connection === 'close') {
            isConnected = false;
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const reason = lastDisconnect?.error?.message || String(lastDisconnect?.error || '');
            lastStatusCode = statusCode ?? 'close';
            lastError = reason;
            const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
            console.log('Conexão fechada.', { statusCode, reason, shouldReconnect });
            // Mantém QR antigo visível apenas se não for logout; em logout limpa para forçar novo pareamento
            if (statusCode === DisconnectReason.loggedOut) {
                currentQrBase64 = null;
            }
            if (shouldReconnect && !reconnecting) {
                reconnecting = true;
                setTimeout(() => {
                    reconnecting = false;
                    connectToWhatsApp().catch((err) => console.error('Erro ao reconectar:', err));
                }, 3000);
            } else if (!shouldReconnect) {
                currentQrBase64 = null;
                console.log('Sessão encerrada/deslogada. Escaneie um novo QR.');
            }
        }
    });
}

// 1. Painel Visual HTML com QR Code em tempo real
app.get('/', (req, res) => {
    res.send(`
        <!DOCTYPE html>
        <html lang="pt-BR">
        <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <title>Conectar WhatsApp Bot</title>
            <style>
                body { font-family: Arial, sans-serif; display: flex; flex-direction: column; align-items: center; justify-content: center; min-height: 100vh; margin: 0; background-color: #f0f2f5; }
                .card { background: white; padding: 2rem; border-radius: 12px; box-shadow: 0 4px 12px rgba(0,0,0,0.1); text-align: center; max-width: 350px; width: 100%; }
                #qr-container { margin: 20px 0; min-height: 250px; display: flex; align-items: center; justify-content: center; }
                img { width: 250px; height: 250px; border-radius: 8px; border: 1px solid #ddd; }
                .status { font-size: 1.1rem; font-weight: bold; margin-bottom: 10px; }
                .connected { color: #2e7d32; }
                .disconnected { color: #d32f2f; }
            </style>
        </head>
        <body>
            <div class="card">
                <h2>Bot WhatsApp</h2>
                <div id="status" class="status disconnected">Verificando...</div>
                <div id="qr-container">Aguardando QR Code...</div>
            </div>

            <script>
                async function checkStatus() {
                    try {
                        const res = await fetch('/status');
                        const data = await res.json();
                        const statusEl = document.getElementById('status');
                        const qrContainer = document.getElementById('qr-container');

                        if (data.connected) {
                            statusEl.innerText = "✅ Conectado com Sucesso!";
                            statusEl.className = "status connected";
                            qrContainer.innerHTML = "<p>O WhatsApp já está pronto para envio de mensagens.</p>";
                        } else if (data.qrCode) {
                            statusEl.innerText = "📱 Escaneie o QR Code";
                            statusEl.className = "status disconnected";
                            qrContainer.innerHTML = '<img src="' + data.qrCode + '" alt="QR Code" />';
                        } else {
                            statusEl.innerText = "Gerando novo QR Code...";
                            if (data.lastStatusCode || data.lastError) {
                                qrContainer.innerHTML = "<p>Status: " + (data.lastStatusCode || '-') + "<br><small>" + (data.lastError || '') + "</small></p>";
                            }
                        }
                    } catch (err) {
                        console.error(err);
                    }
                }

                checkStatus();
                setInterval(checkStatus, 3000); // Atualiza automaticamente a cada 3 segundos
            </script>
        </body>
        </html>
    `);
});

// 2. Rota de Status JSON (para chamadas de API)
app.get('/status', (req, res) => {
    res.json({
        connected: isConnected,
        qrCode: currentQrBase64,
        lastStatusCode,
        lastError,
        lastConnectionUpdate
    });
});

// 3. Rota de Ping
app.get('/ping', (req, res) => {
    res.send('pong');
});

// 4. Rota para Enviar Mensagem
app.post('/send-message', async (req, res) => {
    const { number, message, imageUrl, isGroup } = req.body;

    if (!isConnected) {
        return res.status(400).json({ error: 'WhatsApp não está conectado!' });
    }

    if (!number) {
        return res.status(400).json({ error: 'Número/ID do grupo é obrigatório.' });
    }

    try {
        const jid = isGroup ? `${number}@g.us` : `${number.replace(/[^0-9]/g, '')}@s.whatsapp.net`;

        if (imageUrl) {
            await sock.sendMessage(jid, {
                image: { url: imageUrl },
                caption: message || ''
            });
        } else {
            await sock.sendMessage(jid, { text: message });
        }

        return res.json({ status: 'success', message: 'Mensagem enviada com sucesso!' });
    } catch (error) {
        console.error('Erro ao enviar mensagem:', error);
        return res.status(500).json({ error: 'Erro interno ao enviar mensagem.' });
    }
});

connectToWhatsApp();

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`Servidor rodando na porta ${PORT}`);
});
