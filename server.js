import express from 'express';
import cors from 'cors';
import QRCode from 'qrcode';
import makeWASocket, { useMultiFileAuthState, DisconnectReason } from '@whiskeysockets/baileys';

const app = express();
app.use(express.json());
app.use(cors());

let sock;
let currentQrBase64 = null;
let isConnected = false;

async function connectToWhatsApp() {
    const { state, saveCreds } = await useMultiFileAuthState('auth_info');

    sock = makeWASocket({
        auth: state,
        printQRInTerminal: false
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
            currentQrBase64 = await QRCode.toDataURL(qr);
            isConnected = false;
            console.log('Novo QR Code gerado.');
        }

        if (connection === 'open') {
            console.log('✅ WhatsApp Conectado com sucesso!');
            isConnected = true;
            currentQrBase64 = null;
        }

        if (connection === 'close') {
            isConnected = false;
            const shouldReconnect = (lastDisconnect?.error)?.output?.statusCode !== DisconnectReason.loggedOut;
            console.log('Conexão fechada. Reconectando?', shouldReconnect);
            if (shouldReconnect) {
                connectToWhatsApp();
            } else {
                console.log('Sessão encerrada.');
            }
        }
    });
}

// ----------------------------------------------------
// ROTAS DA APLICAÇÃO
// ----------------------------------------------------

// 1. Rota Principal (Para evitar erro "Not Found")
app.get('/', (req, res) => {
    res.json({
        status: 'Online',
        message: 'Servidor Bot WhatsApp Baileys rodando perfeitamente!',
        connected: isConnected,
        endpoints: {
            status: '/status',
            ping: '/ping',
            sendMessage: '/send-message (POST)'
        }
    });
});

// 2. Rota de Status e QR Code
app.get('/status', (req, res) => {
    res.json({
        connected: isConnected,
        qrCode: currentQrBase64
    });
});

// 3. Rota de Healthcheck (para manter o Render ativo via UptimeRobot)
app.get('/ping', (req, res) => {
    res.send('pong');
});

// 4. Rota para Enviar Mensagem (Texto ou Imagem)
app.post('/send-message', async (req, res) => {
    const { number, message, imageUrl, isGroup } = req.body;

    if (!isConnected) {
        return res.status(400).json({ error: 'WhatsApp não está conectado!' });
    }

    if (!number) {
        return res.status(400).json({ error: 'Número/ID do grupo é obrigatório.' });
    }

    try {
        // Trata o JID: @g.us para grupos, @s.whatsapp.net para contatos individuais
        const jid = isGroup ? `${number}@g.us` : `${number.replace(/[^0-9]/g, '')}@s.whatsapp.net`;

        if (imageUrl) {
            // Envio de imagem com legenda
            await sock.sendMessage(jid, {
                image: { url: imageUrl },
                caption: message || ''
            });
        } else {
            // Envio apenas de texto
            await sock.sendMessage(jid, { text: message });
        }

        return res.json({ status: 'success', message: 'Mensagem enviada com sucesso!' });
    } catch (error) {
        console.error('Erro ao enviar mensagem:', error);
        return res.status(500).json({ error: 'Erro interno ao enviar mensagem.' });
    }
});

// Inicializa a conexão
connectToWhatsApp();

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`Servidor rodando na porta ${PORT}`);
});
