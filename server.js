const express    = require('express');
const cors       = require('cors');
const youtubeDl  = require('youtube-dl-exec');
const ffmpeg     = require('fluent-ffmpeg');
const ffmpegPath = require('ffmpeg-static');
const fs         = require('fs');
const path       = require('path');
const { v4: uuidv4 } = require('uuid');
const { spawn }  = require('child_process');

ffmpeg.setFfmpegPath(ffmpegPath);

const app     = express();
const PORT    = 3333;
const YTDLP   = youtubeDl.constants.YOUTUBE_DL_PATH; // path ke yt-dlp.exe

app.use(cors({
  exposedHeaders: ['Content-Disposition']
}));
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public'), {
  etag: false,
  lastModified: false,
  setHeaders: (res, path) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.setHeader('Surrogate-Control', 'no-store');
  }
}));

// Temp folder for converted files
const TEMP_DIR = path.join(__dirname, 'temp');
if (!fs.existsSync(TEMP_DIR)) fs.mkdirSync(TEMP_DIR);

// Cleanup temp files older than 10 minutes
setInterval(() => {
  try {
    const now = Date.now();
    fs.readdirSync(TEMP_DIR).forEach(file => {
      const fp = path.join(TEMP_DIR, file);
      try { if (now - fs.statSync(fp).mtimeMs > 600000) fs.unlinkSync(fp); } catch {}
    });
  } catch {}
}, 5 * 60 * 1000);

// ─── Helpers ──────────────────────────────────────────────────────

function formatDuration(seconds) {
  if (!seconds) return '0:00';
  const s   = parseInt(seconds, 10);
  const h   = Math.floor(s / 3600);
  const m   = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2,'0')}:${String(sec).padStart(2,'0')}`;
  return `${m}:${String(sec).padStart(2,'0')}`;
}

function safeFilename(title) {
  return (title || 'audio')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '')
    .replace(/\s+/g, '_')
    .slice(0, 120);
}

function isValidYouTubeUrl(url) {
  return /^(https?:\/\/)?(www\.)?(youtube\.com\/(watch\?v=|shorts\/|live\/)|youtu\.be\/)[^\s]+/.test((url || '').trim());
}

function cleanYouTubeUrl(url) {
  if (!url) return '';
  url = url.trim();
  
  // Normalize protocol
  let normalizedUrl = url;
  if (!/^https?:\/\//i.test(url)) {
    normalizedUrl = 'https://' + url;
  }

  try {
    const parsed = new URL(normalizedUrl);
    const hostname = parsed.hostname.toLowerCase();
    
    // Check if it's a YouTube domain
    if (hostname.includes('youtube.com') || hostname === 'youtu.be') {
      if (hostname === 'youtu.be') {
        const videoId = parsed.pathname.substring(1);
        if (videoId) {
          return `https://www.youtube.com/watch?v=${videoId}`;
        }
      } else {
        if (parsed.pathname === '/watch') {
          const videoId = parsed.searchParams.get('v');
          if (videoId) {
            return `https://www.youtube.com/watch?v=${videoId}`;
          }
        } else if (parsed.pathname.startsWith('/shorts/')) {
          const videoId = parsed.pathname.split('/')[2];
          if (videoId) {
            return `https://www.youtube.com/shorts/${videoId}`;
          }
        } else if (parsed.pathname.startsWith('/live/')) {
          const videoId = parsed.pathname.split('/')[2];
          if (videoId) {
            return `https://www.youtube.com/live/${videoId}`;
          }
        }
      }
    }
  } catch (e) {
    // Fallback to regex
  }

  // Fallback regex cleaning
  const match = url.match(/(?:youtube\.com\/(?:watch\?v=|shorts\/|live\/)|youtu\.be\/)([a-zA-Z0-9_-]{11})/);
  if (match) {
    const videoId = match[1];
    if (url.includes('/shorts/')) {
      return `https://www.youtube.com/shorts/${videoId}`;
    }
    if (url.includes('/live/')) {
      return `https://www.youtube.com/live/${videoId}`;
    }
    return `https://www.youtube.com/watch?v=${videoId}`;
  }

  return url;
}

// ─── GET VIDEO INFO ───────────────────────────────────────────────

app.post('/api/info', async (req, res) => {
  let { url } = req.body || {};
  url = cleanYouTubeUrl(url);
  if (!url || !isValidYouTubeUrl(url)) {
    return res.status(400).json({ error: 'URL YouTube tidak valid.' });
  }

  try {
    const info = await youtubeDl(url, {
      dumpSingleJson:    true,
      noWarnings:        true,
      noCallHome:        true,
      format:            'bestaudio/best',
    });

    const thumbs = Array.isArray(info.thumbnails) ? info.thumbnails : [];
    const thumb  = thumbs.length
      ? thumbs[thumbs.length - 1].url
      : `https://img.youtube.com/vi/${info.id}/maxresdefault.jpg`;

    res.json({
      title:      info.title,
      author:     info.uploader || info.channel || 'Unknown',
      duration:   formatDuration(info.duration),
      thumbnail:  thumb,
      views:      (info.view_count || 0).toLocaleString('id-ID'),
      channel_id: info.channel_id || null,
      channel_url: info.channel_url || null,
    });
  } catch (err) {
    console.error('[INFO ERROR]', err.stderr || err.message || err);
    res.status(500).json({
      error: 'Gagal mendapatkan info video. Pastikan URL valid dan video tidak private.',
    });
  }
});

// ─── DOWNLOAD → MP3 ──────────────────────────────────────────────

app.all('/api/download', async (req, res) => {
  let url = (req.body && req.body.url) || req.query.url;
  let duration = (req.body && req.body.duration) || req.query.duration;
  url = cleanYouTubeUrl(url);
  if (!url || !isValidYouTubeUrl(url)) {
    return res.status(400).json({ error: 'URL YouTube tidak valid.' });
  }

  let tempFile = null;

  try {
    // 1. Get metadata to build filename
    const info  = await youtubeDl(url, { dumpSingleJson: true, noWarnings: true, format: 'bestaudio/best' });
    
    let fname = `${safeFilename(info.title)}_${uuidv4().slice(0,8)}.mp3`;
    const parsedDuration = parseInt(duration, 10);
    if (parsedDuration > 0) {
      fname = `${safeFilename(info.title)}_cuplikan_${parsedDuration}s_${uuidv4().slice(0,8)}.mp3`;
    }
    
    tempFile = path.join(TEMP_DIR, fname);

    // 2. Spawn yt-dlp piping raw audio → ffmpeg → mp3 file
    await new Promise((resolve, reject) => {
      const ytProc = spawn(YTDLP, [
        url,
        '--format', 'bestaudio/best',
        '--no-warnings',
        '--concurrent-fragments', '8',
        '-o', '-',   // stdout
      ], { stdio: ['ignore', 'pipe', 'pipe'] });

      ytProc.stderr.on('data', d => process.stderr.write(d));
      ytProc.on('error', err => reject(new Error('yt-dlp spawn failed: ' + err.message)));

      let ffCmd = ffmpeg(ytProc.stdout)
        .audioBitrate(320)
        .audioFrequency(44100)
        .audioChannels(2)
        .audioCodec('libmp3lame')
        .format('mp3')
        .on('error', err => { 
          ytProc.kill('SIGKILL'); 
          reject(err); 
        })
        .on('end', () => {
          ytProc.kill('SIGKILL');
          resolve();
        });

      if (parsedDuration > 0) {
        ffCmd = ffCmd.duration(parsedDuration);
      }

      ffCmd.save(tempFile);
    });

    // 3. Stream file to client
    const stat = fs.statSync(tempFile);
    res.setHeader('Content-Type', 'audio/mpeg');
    // Set standard RFC 5987 header support for filenames
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(fname)}"; filename*=UTF-8''${encodeURIComponent(fname)}`);
    res.setHeader('Content-Length', stat.size);

    const rs = fs.createReadStream(tempFile);
    rs.pipe(res);
    rs.on('end', () => setTimeout(() => { try { fs.unlinkSync(tempFile); } catch {} }, 5000));

  } catch (err) {
    console.error('[DOWNLOAD ERROR]', err.stderr || err.message || err);
    if (tempFile) try { fs.unlinkSync(tempFile); } catch {}
    if (!res.headersSent) {
      res.status(500).json({ error: 'Gagal mengunduh. Video mungkin terbatas atau tidak tersedia.' });
    }
  }
});

// ─── DOWNLOAD → VIDEO ─────────────────────────────────────────────

app.all('/api/download-video', async (req, res) => {
  let url = (req.body && req.body.url) || req.query.url;
  let quality = (req.body && req.body.quality) || req.query.quality || '1080';
  url = cleanYouTubeUrl(url);
  
  if (!url || !isValidYouTubeUrl(url)) {
    return res.status(400).json({ error: 'URL YouTube tidak valid.' });
  }

  let tempFile = null;

  try {
    // 1. Get metadata to build filename
    const info = await youtubeDl(url, { dumpSingleJson: true, noWarnings: true, format: 'bestaudio/best' });
    
    const cleanTitle = safeFilename(info.title);
    const fname = `${cleanTitle}_${quality}p_${uuidv4().slice(0,8)}.mp4`;
    tempFile = path.join(TEMP_DIR, fname);

    // 2. Select format: prefer H.264 (avc1) to avoid AV1/VP9 which many players can't play
    const formatStr = `bestvideo[height<=${quality}][vcodec^=avc1][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=${quality}][ext=mp4]+bestaudio[ext=m4a]/best[height<=${quality}][ext=mp4]/best`;

    // 3. Spawn yt-dlp to download, merge, and recode if necessary to guarantee Windows/iOS playability
    await new Promise((resolve, reject) => {
      const ytProc = spawn(YTDLP, [
        url,
        '--format', formatStr,
        '--merge-output-format', 'mp4',
        '--recode-video', 'mp4',
        '--ffmpeg-location', ffmpegPath,
        '--no-warnings',
        '-o', tempFile
      ], { stdio: ['ignore', 'pipe', 'pipe'] });

      let stderrLog = '';
      ytProc.stderr.on('data', chunk => { stderrLog += chunk; });

      ytProc.on('close', code => {
        if (code === 0 && fs.existsSync(tempFile)) {
          resolve();
        } else {
          reject(new Error(`yt-dlp failed with code ${code}. Stderr: ${stderrLog}`));
        }
      });
      ytProc.on('error', err => reject(err));
    });

    // 4. Stream MP4 file to client
    const stat = fs.statSync(tempFile);
    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(fname)}"; filename*=UTF-8''${encodeURIComponent(fname)}`);
    res.setHeader('Content-Length', stat.size);

    const rs = fs.createReadStream(tempFile);
    rs.pipe(res);
    rs.on('end', () => setTimeout(() => { try { fs.unlinkSync(tempFile); } catch {} }, 10000));

  } catch (err) {
    console.error('[VIDEO DOWNLOAD ERROR]', err.stderr || err.message || err);
    if (tempFile) try { fs.unlinkSync(tempFile); } catch {}
    if (!res.headersSent) {
      res.status(500).json({ error: 'Gagal mengunduh video. Kualitas mungkin tidak tersedia atau batas koneksi terlampaui.' });
    }
  }
});

// ─── CHANNEL VIDEOS ──────────────────────────────────────────────

app.post('/api/channel-videos', async (req, res) => {
  const { channelId, channelUrl, limit = 24 } = req.body || {};
  if (!channelId && !channelUrl) {
    return res.status(400).json({ error: 'Channel ID atau URL diperlukan.' });
  }

  // Convert Channel ID (UC...) to Uploads Playlist ID (UU...) for 100% reliable crawler-free flat dumps
  let playlistUrl = null;
  if (channelId && channelId.startsWith('UC')) {
    playlistUrl = `https://www.youtube.com/playlist?list=UU${channelId.substring(2)}`;
  } else if (channelUrl) {
    playlistUrl = channelUrl.replace(/\/$/, '') + '/videos';
  }

  if (!playlistUrl) {
    return res.status(400).json({ error: 'Gagal membuat URL playlist channel.' });
  }

  try {
    const result = await youtubeDl(playlistUrl, {
      dumpSingleJson:  true,
      noWarnings:      true,
      noCallHome:      true,
      flatPlaylist:    true,
      playlistEnd:     limit,
    });

    const entries = Array.isArray(result.entries) ? result.entries : [];

    const videos = entries
      .filter(e => e && e.id)
      .map(e => ({
        id:        e.id,
        title:     e.title || 'Untitled',
        url:       `https://www.youtube.com/watch?v=${e.id}`,
        duration:  formatDuration(e.duration),
        views:     e.view_count ? e.view_count.toLocaleString('id-ID') : null,
        thumbnail: `https://img.youtube.com/vi/${e.id}/mqdefault.jpg`,
      }));

    res.json({ videos, channelName: result.uploader || result.channel || result.title || '' });
  } catch (err) {
    console.error('[CHANNEL ERROR]', err.stderr || err.message || err);
    res.status(500).json({ error: 'Gagal mengambil daftar video channel.' });
  }
});

// ─── PLAYLIST INFO ────────────────────────────────────────────────

app.post('/api/playlist-info', async (req, res) => {
  const { url } = req.body || {};
  if (!url) {
    return res.status(400).json({ error: 'URL Playlist diperlukan.' });
  }

  try {
    const result = await youtubeDl(url, {
      dumpSingleJson:  true,
      noWarnings:      true,
      noCallHome:      true,
      flatPlaylist:    true,
    });

    const entries = Array.isArray(result.entries) ? result.entries : [];
    const videos = entries
      .filter(e => e && e.id)
      .map((e, index) => ({
        id:        e.id,
        index:     index + 1,
        title:     e.title || 'Untitled',
        url:       `https://www.youtube.com/watch?v=${e.id}`,
        duration:  formatDuration(e.duration),
      }));

    res.json({
      playlistTitle: result.title || 'Playlist YouTube',
      videos,
    });
  } catch (err) {
    console.error('[PLAYLIST INFO ERROR]', err.stderr || err.message || err);
    res.status(500).json({ error: 'Gagal mengambil informasi playlist. Pastikan URL valid dan playlist bersifat publik.' });
  }
});

// ─── START ────────────────────────────────────────────────────────

app.listen(PORT, () => {
  console.log(`\n🎵  YouTube MP3 Downloader  →  http://localhost:${PORT}`);
  console.log(`🔧  yt-dlp binary: ${YTDLP}\n`);
});
