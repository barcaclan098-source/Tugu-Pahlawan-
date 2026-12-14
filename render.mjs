import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright';

const PORT = 4173;
const FPS = Number(process.env.FPS || 30); // Bisa 30 atau 60
const OUTPUT_FILE = process.env.OUTPUT_FILE || 'output.mp4';
const HTML_PATH = path.resolve('index.html');

// 1. Server HTTP lokal sederhana agar importmap & ES Module berjalan mulus
const server = http.createServer((req, res) => {
  if (req.url === '/' || req.url === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    fs.createReadStream(HTML_PATH).pipe(res);
  } else {
    res.writeHead(404);
    res.end('Not found');
  }
});

await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve));
console.log(`Server lokal berjalan di http://127.0.0.1:${PORT}`);

// 2. Jalankan Chromium dengan WebGL aktif di environment headless Linux
const browser = await chromium.launch({
  headless: true,
  args: [
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--disable-dev-shm-usage',
    '--enable-webgl',
    '--ignore-gpu-blocklist',
    '--use-gl=angle',
    '--use-angle=swiftshader',
    '--enable-unsafe-swiftshader'
  ]
});

const context = await browser.newContext({
  viewport: { width: 1080, height: 1920 },
  deviceScaleFactor: 1
});
const page = await context.newPage();

page.on('pageerror', (err) => console.error('Page Error:', err));

await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'networkidle' });
await page.waitForFunction(() => typeof window.renderAt === 'function' && typeof window.DURATION === 'number');

const duration = await page.evaluate(() => window.DURATION);
const totalFrames = Math.round(duration * FPS);
console.log(`Mulai render: ${duration} detik @ ${FPS} FPS (${totalFrames} frame)...`);

// 3. Jalankan FFmpeg via pipe (tanpa menyimpan ratusan file PNG sementara ke disk)
const ffmpeg = spawn('ffmpeg', [
  '-y',
  '-f', 'image2pipe',
  '-vcodec', 'png',
  '-framerate', String(FPS),
  '-i', '-',
  '-c:v', 'libx264',
  '-pix_fmt', 'yuv420p',
  '-r', String(FPS),
  '-crf', '18',
  '-preset', 'medium',
  '-movflags', '+faststart',
  OUTPUT_FILE
], { stdio: ['pipe', 'inherit', 'inherit'] });

const ffmpegDone = new Promise((resolve, reject) => {
  ffmpeg.on('close', (code) => {
    if (code === 0) resolve();
    else reject(new Error(`FFmpeg keluar dengan kode ${code}`));
  });
  ffmpeg.on('error', reject);
});

// 4. Render frame demi frame secara deterministik
for (let i = 0; i < totalFrames; i++) {
  const t = i / FPS;
  await page.evaluate(async (timeSec) => {
    window.renderAt(timeSec);
    // Pastikan DOM HUD & WebGL selesai di-paint sebelum screenshot
    await new Promise((r) => requestAnimationFrame(r));
  }, t);

  const frameBuffer = await page.screenshot({ type: 'png' });
  const canContinue = ffmpeg.stdin.write(frameBuffer);
  if (!canContinue) {
    await new Promise((r) => ffmpeg.stdin.once('drain', r));
  }

  if ((i + 1) % FPS === 0 || i === totalFrames - 1) {
    console.log(`Progress: ${i + 1}/${totalFrames} frame (${((i + 1) / FPS).toFixed(1)}s)`);
  }
}

ffmpeg.stdin.end();
await ffmpegDone;

await browser.close();
server.close();
console.log(`Render selesai! File tersimpan sebagai ${OUTPUT_FILE}`);
