// src/services/media.js
import fs from 'fs'

let sharp = null
try {
    sharp = (await import('sharp')).default
    // Configure libvips cache and concurrency to prevent RAM bloat on Render (512MB limit)
    if (sharp) {
        sharp.cache({ files: 0, memory: 32, items: 50 })
        sharp.concurrency(1)
        sharp.simd(true)
    }
} catch (e) {
    // Sharp tidak ada di Lite Mode, kita abaikan saja.
    // Nanti error handling ditangkap di fungsi yang pakai sharp.
}

import path from 'path'
import https from 'https'
import { exec, execSync } from 'child_process'
import util from 'util'
import crypto from 'crypto'
import { logger } from '../utils/logger.js'
import { addExif } from './exif.js'
import { hfStorage } from './hfStorage.js'

const execPromise = util.promisify(exec)

let resolvedFfmpegPath = null
export function getFfmpegPath() {
    if (resolvedFfmpegPath) return resolvedFfmpegPath
    try {
        execSync('ffmpeg -version', { stdio: 'ignore' })
        resolvedFfmpegPath = 'ffmpeg'
        return resolvedFfmpegPath
    } catch {
        const installerPaths = [
            path.resolve('./storage/bin/ffmpeg'),
            path.resolve('./storage/bin/ffmpeg.exe'),
            path.resolve('../Sesuatu/node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe'),
            path.resolve('./node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe'),
            'C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe'
        ]
        for (const p of installerPaths) {
            if (fs.existsSync(p)) {
                resolvedFfmpegPath = `"${p}"`
                return resolvedFfmpegPath
            }
        }
    }
    resolvedFfmpegPath = 'ffmpeg'
    return resolvedFfmpegPath
}


const EMOJI_CACHE_DIR = path.resolve('./storage/media/emoji-cache')

function emojiToCodepoint(emoji) {
    const codepoints = []
    const chars = [...emoji]
    for (let i = 0; i < chars.length; i++) {
        const cp = chars[i].codePointAt(0)
        if (cp === 0xFE0F) continue
        codepoints.push(cp.toString(16).toLowerCase())
    }
    return codepoints.join('-')
}

async function fetchEmojiPng(emoji) {
    if (!fs.existsSync(EMOJI_CACHE_DIR)) fs.mkdirSync(EMOJI_CACHE_DIR, { recursive: true })
    const cp = emojiToCodepoint(emoji)
    const cachePath = path.join(EMOJI_CACHE_DIR, `${cp}.png`)

    if (fs.existsSync(cachePath) && fs.statSync(cachePath).size > 100) return cachePath

    // CDN endpoints with high availability
    const cdnUrls = [
        `https://cdn.jsdelivr.net/gh/twitter/twemoji@14.0.2/assets/72x72/${cp}.png`,
        `https://cdnjs.cloudflare.com/ajax/libs/twemoji/14.0.2/72x72/${cp}.png`,
        `https://raw.githubusercontent.com/jdecked/twemoji/main/assets/72x72/${cp}.png`
    ]

    const downloadFromUrl = (url) => new Promise((resolve) => {
        const req = https.get(url, { timeout: 8000 }, (res) => {
            if (res.statusCode === 301 || res.statusCode === 302) {
                const redirectReq = https.get(res.headers.location, { timeout: 8000 }, (res2) => {
                    if (res2.statusCode !== 200) return resolve(false)
                    const file = fs.createWriteStream(cachePath)
                    res2.pipe(file)
                    file.on('finish', () => { file.close(); resolve(true) })
                    file.on('error', () => resolve(false))
                })
                redirectReq.on('error', () => resolve(false))
                redirectReq.on('timeout', () => { redirectReq.destroy(); resolve(false) })
                return
            }
            if (res.statusCode !== 200) {
                return resolve(false)
            }
            const file = fs.createWriteStream(cachePath)
            res.pipe(file)
            file.on('finish', () => { file.close(); resolve(true) })
            file.on('error', () => resolve(false))
        })
        req.on('error', () => resolve(false))
        req.on('timeout', () => { req.destroy(); resolve(false) })
    })

    for (const url of cdnUrls) {
        try {
            const ok = await downloadFromUrl(url)
            if (ok && fs.existsSync(cachePath) && fs.statSync(cachePath).size > 100) {
                return cachePath
            }
            if (fs.existsSync(cachePath)) {
                try { fs.unlinkSync(cachePath) } catch {}
            }
        } catch (_) {}
    }

    return null
}

function pngToDataUri(filePath) {
    const buf = fs.readFileSync(filePath)
    return `data:image/png;base64,${buf.toString('base64')}`
}

const EMOJI_REGEX = /(?:\p{Emoji_Presentation}|\p{Emoji}\uFE0F|\p{Emoji_Modifier_Base})(?:\p{Emoji_Modifier})?(?:\u200D(?:\p{Emoji_Presentation}|\p{Emoji}\uFE0F|\p{Emoji_Modifier_Base})(?:\p{Emoji_Modifier})?)*/gu;

function detectEmojis(text) {
    if (!text) return []
    const matches = [...text.matchAll(EMOJI_REGEX)]
    return [...new Set(matches.map(m => m[0]))]
}

async function prepareEmojiMap(text) {
    const emojis = detectEmojis(text)
    const map = new Map()
    await Promise.all(emojis.map(async (emoji) => {
        try {
            const filePath = await fetchEmojiPng(emoji)
            if (filePath) map.set(emoji, pngToDataUri(filePath))
        } catch (e) { }
    }))
    return map
}

export class MediaService {
    constructor() {
        this.allowedMimeTypes = ['image/jpeg', 'image/png', 'image/webp']
        this.maxSizeBytes = 5 * 1024 * 1024 // 5 MB
        this.storageDir = path.resolve(process.cwd(), 'storage', 'uploads')
        this.ensureStorageDirExists()
        this.#initFontconfig()
        this.#loadFontBase64()
    }

    ensureStorageDirExists() {
        if (!fs.existsSync(this.storageDir)) {
            fs.mkdirSync(this.storageDir, { recursive: true })
        }
    }

    #initFontconfig() {
        try {
            const configDir = path.resolve('./storage/database')
            const fontDir = path.resolve('./src/assets/fonts')
            const cacheDir = path.resolve('./storage/database/fontcache')
            const configFile = path.join(configDir, 'fonts.conf')

            if (!fs.existsSync(configDir)) fs.mkdirSync(configDir, { recursive: true })
            if (!fs.existsSync(fontDir)) fs.mkdirSync(fontDir, { recursive: true })
            if (!fs.existsSync(cacheDir)) fs.mkdirSync(cacheDir, { recursive: true })

            const config = `<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "fonts.dtd">
<fontconfig>
    <dir>${fontDir}</dir>
    <dir>/usr/share/fonts</dir>
    <dir>/usr/local/share/fonts</dir>
    <cachedir>${cacheDir}</cachedir>
</fontconfig>`

            fs.writeFileSync(configFile, config, 'utf8')
            process.env.FONTCONFIG_FILE = configFile
            console.log(`⚙️ [MediaService] Fontconfig ready → ${fontDir}`)
        } catch (e) {
            console.error('❌ [MediaService] Fontconfig init gagal:', e.message)
        }
    }

    #loadFontBase64() {
        try {
            const fontDir = path.resolve('./src/assets/fonts')
            const impactNames = ['Impact.ttf', 'impact.ttf']
            for (const name of impactNames) {
                const p = path.join(fontDir, name)
                if (fs.existsSync(p)) {
                    this.impactBase64 = fs.readFileSync(p).toString('base64')
                    console.log(`⚙️ [MediaService] Loaded ${name} base64 (${this.impactBase64.length} chars)`)
                    break
                }
            }

            const arialnNames = ['arialn.ttf', 'ARIALN.TTF', 'arial.ttf']
            for (const name of arialnNames) {
                const p = path.join(fontDir, name)
                if (fs.existsSync(p)) {
                    this.arialnBase64 = fs.readFileSync(p).toString('base64')
                    console.log(`⚙️ [MediaService] Loaded ${name} base64 (${this.arialnBase64.length} chars)`)
                    break
                }
            }
        } catch (e) {
            console.warn('⚠️ [MediaService] Font base64 init warning:', e.message)
        }
    }

    #getSvgFontStyle() {
        // If fonts are missing, re-try loading once
        if (!this.impactBase64 || !this.arialnBase64) {
            this.#loadFontBase64()
        }
        const rules = []
        if (this.impactBase64) {
            rules.push(`@font-face { font-family: 'Impact'; src: url('data:font/truetype;charset=utf-8;base64,${this.impactBase64}') format('truetype'); font-weight: normal; font-style: normal; }`)
            rules.push(`@font-face { font-family: 'Impact'; src: url('data:font/truetype;charset=utf-8;base64,${this.impactBase64}') format('truetype'); font-weight: bold; font-style: normal; }`)
        }
        if (this.arialnBase64) {
            rules.push(`@font-face { font-family: 'Arial Narrow'; src: url('data:font/truetype;charset=utf-8;base64,${this.arialnBase64}') format('truetype'); font-weight: normal; font-style: normal; }`)
            rules.push(`@font-face { font-family: 'Arial Narrow'; src: url('data:font/truetype;charset=utf-8;base64,${this.arialnBase64}') format('truetype'); font-weight: bold; font-style: normal; }`)
        }
        if (rules.length === 0) return ''
        return `<defs><style type="text/css">\n${rules.join('\n')}\n</style></defs>`
    }

    #wrapText(text, maxCharsPerLine = 11) {
        const words = text.trim().split(/\s+/).filter(Boolean)
        const visualLen = str => {
            const noEmoji = str.replace(EMOJI_REGEX, 'XX')
            return [...noEmoji].reduce((n, ch) => n + (ch.codePointAt(0) > 0x2000 ? 2 : 1), 0)
        }

        let lines = []
        let currentLine = ''

        for (const word of words) {
            const wLen = visualLen(word)
            const lineLen = visualLen(currentLine)

            if (!currentLine) {
                if (wLen <= maxCharsPerLine) {
                    currentLine = word
                } else {
                    let temp = word
                    while (visualLen(temp) > maxCharsPerLine) {
                        let cutIndex = 0
                        let cutLen = 0
                        for (let i = 0; i < temp.length; i++) {
                            const cp = temp.codePointAt(i)
                            const cl = cp > 0x2000 ? 2 : 1
                            if (cutLen + cl > maxCharsPerLine) break
                            cutLen += cl
                            cutIndex = i + 1
                        }
                        if (cutIndex === 0) cutIndex = 1
                        lines.push(temp.substring(0, cutIndex))
                        temp = temp.substring(cutIndex)
                    }
                    if (temp) currentLine = temp
                }
            } else if (lineLen + 1 + wLen <= maxCharsPerLine) {
                currentLine += ' ' + word
            } else {
                lines.push(currentLine)
                if (wLen <= maxCharsPerLine) {
                    currentLine = word
                } else {
                    let temp = word
                    while (visualLen(temp) > maxCharsPerLine) {
                        let cutIndex = 0
                        let cutLen = 0
                        for (let i = 0; i < temp.length; i++) {
                            const cp = temp.codePointAt(i)
                            const cl = cp > 0x2000 ? 2 : 1
                            if (cutLen + cl > maxCharsPerLine) break
                            cutLen += cl
                            cutIndex = i + 1
                        }
                        if (cutIndex === 0) cutIndex = 1
                        lines.push(temp.substring(0, cutIndex))
                        temp = temp.substring(cutIndex)
                    }
                    currentLine = temp
                }
            }
        }
        if (currentLine) lines.push(currentLine)
        return lines
    }

    #escapeXml(str) {
        return str
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .trim()
    }

    #processTextAdaptive(text, isBottom = false) {
        if (!text) return { lines: [], fontSize: 60, startY: 0, lineSpacing: 0 }

        const clean = text.trim().toUpperCase()
        if (!clean) return { lines: [], fontSize: 60, startY: 0, lineSpacing: 0 }

        const words = clean.split(/\s+/).filter(Boolean)
        if (words.length === 0) return { lines: [], fontSize: 60, startY: 0, lineSpacing: 0 }

        let lines = []
        // Batas aman: Maksimal 2 baris saja per region
        if (words.length === 1) {
            if (clean.length > 16) {
                const mid = Math.ceil(clean.length / 2)
                lines = [clean.slice(0, mid), clean.slice(mid)]
            } else {
                lines = [clean]
            }
        } else if (clean.length <= 14) {
            lines = [clean]
        } else {
            // Perhitungan otomatis pindah baris per karakter (titik tengah karakter)
            // agar pembagian kedua baris simetris dan pemenggalan kata tetap natural
            const targetMid = clean.length / 2
            let bestSplitIndex = 1
            let minDistanceToMid = Infinity

            let charCountSoFar = 0
            for (let i = 0; i < words.length - 1; i++) {
                charCountSoFar += words[i].length
                if (i > 0) charCountSoFar += 1 // spasi
                const distance = Math.abs(charCountSoFar - targetMid)
                if (distance < minDistanceToMid) {
                    minDistanceToMid = distance
                    bestSplitIndex = i + 1
                }
            }

            const line1 = words.slice(0, bestSplitIndex).join(' ')
            const line2 = words.slice(bestSplitIndex).join(' ')
            lines = [line1, line2]
        }

        const maxLineLen = Math.max(...lines.map(l => l.length))
        // Ukuran font proporsional, sedikit lebih kecil (~20-25%) agar estetis dan tidak menutupi gambar
        let fontSize = Math.floor(450 / (maxLineLen * 0.49))
        fontSize = Math.max(16, Math.min(62, fontSize))

        const lineSpacing = fontSize * 1.10
        // Posisi vertikal mepet ke batas atas/bawah kanvas (~7-10px margin)
        const startY = isBottom
            ? (lines.length === 1 ? 512 - 12 : 512 - 12 - lineSpacing)
            : 6 + (fontSize * 0.94)

        return { lines, fontSize, startY, lineSpacing }
    }

    #renderLine(line, y, fontSize, opts) {
        const {
            x = 256,
            textAnchor = 'middle',
            fontFamily = "Impact, 'Arial Narrow', sans-serif",
            fontWeight = 'bold',
            fill = 'white',
            stroke = null,
            strokeWidth = '0',
            emojiMap = new Map(),
            letterSpacing = '0px'
        } = opts

        if (!line || !line.trim()) return ''

        const strokeAttr = stroke ? `stroke="${stroke}" stroke-width="${strokeWidth}" stroke-linejoin="round" paint-order="stroke fill"` : ''
        const emojis = detectEmojis(line)

        // Native SVG text rendering (100% natural typography & kerning) when no emojis
        if (emojis.length === 0) {
            return `<text x="${x}" y="${y}" text-anchor="${textAnchor}" font-family="${fontFamily}" font-weight="${fontWeight}" font-size="${fontSize}px" fill="${fill}" letter-spacing="${letterSpacing}" ${strokeAttr}>${this.#escapeXml(line)}</text>\n`
        }

        // Line contains emojis: layout segments cleanly
        const emojiSize = fontSize * 1.05
        const isImpact = fontFamily.toLowerCase().includes('impact')
        const charWidth = isImpact ? fontSize * 0.45 : fontSize * 0.42
        const spaceWidth = isImpact ? fontSize * 0.28 : fontSize * 0.22

        const parts = []
        let lastIdx = 0
        for (const match of line.matchAll(EMOJI_REGEX)) {
            const emoji = match[0]
            const matchIdx = match.index
            if (matchIdx > lastIdx) {
                const textPart = line.substring(lastIdx, matchIdx)
                if (textPart) parts.push({ type: 'text', val: textPart })
            }
            parts.push({ type: 'emoji', val: emoji })
            lastIdx = matchIdx + emoji.length
        }
        if (lastIdx < line.length) {
            const remaining = line.substring(lastIdx)
            if (remaining) parts.push({ type: 'text', val: remaining })
        }

        const partWidths = parts.map(p => {
            if (p.type === 'emoji') return emojiSize
            const trimmed = p.val.trim()
            const leadingSpace = p.val.startsWith(' ') ? spaceWidth : 0
            const trailingSpace = p.val.endsWith(' ') ? spaceWidth : 0
            return leadingSpace + ([...trimmed].length * charWidth) + trailingSpace
        })

        const totalWidth = partWidths.reduce((a, b) => a + b, 0)
        let currentX = textAnchor === 'middle' ? (x - totalWidth / 2) : x

        let elements = ''
        parts.forEach((p, i) => {
            const pWidth = partWidths[i]
            if (p.type === 'emoji') {
                const dataUri = emojiMap.get(p.val) ?? emojiMap.get(p.val.trim())
                if (dataUri) {
                    elements += `<image href="${dataUri}" x="${currentX}" y="${y - emojiSize * 0.84}" width="${emojiSize}" height="${emojiSize}"/>\n`
                }
            } else {
                elements += `<text x="${currentX}" y="${y}" text-anchor="start" font-family="${fontFamily}" font-weight="${fontWeight}" font-size="${fontSize}px" fill="${fill}" letter-spacing="${letterSpacing}" ${strokeAttr}>${this.#escapeXml(p.val)}</text>\n`
            }
            currentX += pWidth
        })

        return elements
    }


    async #executeRembg(buffer) {
        const tmpDir = path.resolve('./storage/media/tmp')
        if (!fs.existsSync(tmpDir)) fs.mkdirSync(tmpDir, { recursive: true })

        const id = crypto.randomBytes(4).toString('hex')
        const inputPath = path.join(tmpDir, `${id}_rb_in.png`)
        const outputPath = path.join(tmpDir, `${id}_rb_out.png`)

        fs.writeFileSync(inputPath, buffer)
        try {
            const pythonCmd = process.env.PYTHON_CMD || 'python3'
            await execPromise(`"${pythonCmd}" -m rembg i "${inputPath}" "${outputPath}"`)
            return fs.readFileSync(outputPath)
        } catch (err) {
            logger.warn('⚠️ [Rembg Local Failed, falling back to Remote API]: ' + err.message)
            try {
                const { Client } = await import('@gradio/client')
                const app = await Client.connect('KenjieDec/RemBG')
                const blob = new Blob([buffer], { type: 'image/png' })
                
                const result = await app.predict('/inference', [
                    blob,
                    'u2net',
                    0,
                    0
                ])
                
                const outImage = result.data[0]
                if (!outImage || !outImage.url) {
                    throw new Error('Gagal mendapatkan URL gambar transparan dari server API.')
                }
                
                const axios = (await import('axios')).default
                const response = await axios.get(outImage.url, { responseType: 'arraybuffer' })
                return Buffer.from(response.data)
            } catch (remoteErr) {
                logger.error(remoteErr, '❌ [Rembg Remote Error]')
                throw new Error('Gagal memproses penghapusan latar belakang (lokal & remote).')
            }
        } finally {
            if (fs.existsSync(inputPath)) fs.unlinkSync(inputPath)
            if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath)
        }
    }

    /**
     * Validate image input parameters. (Used by v2 backend controllers)
     */
    validateImage(metadata) {
        if (!this.allowedMimeTypes.includes(metadata.mimeType)) {
            return {
                isValid: false,
                reason: `Format gambar tidak didukung. Format yang diizinkan: ${this.allowedMimeTypes.join(', ')}`,
            }
        }

        if (metadata.sizeBytes > this.maxSizeBytes) {
            return {
                isValid: false,
                reason: `Ukuran berkas melebihi batas maksimum 5MB.`,
            }
        }

        return { isValid: true }
    }

    /**
     * Compresses image to optimize resource utilization (placeholder logic for future dependency plugins).
     */
    async compressImage(buffer) {
        return buffer
    }

    /**
     * Saves image buffer to HuggingFace and returns the accessible asset URL.
     */
    async saveAvatar(userId, buffer, filename) {
        const ext = path.extname(filename) || '.png'
        const hfFilename = `avatars/${userId}_${Date.now()}${ext}`
        const processedBuffer = await this.compressImage(buffer)
        
        try {
            return await hfStorage.uploadMedia(processedBuffer, hfFilename)
        } catch (e) {
            logger.error(`[MediaService] Gagal upload avatar ${hfFilename} ke HF, fallback ke lokal`, e.message)
            // Fallback ke lokal jika gagal
            const absolutePath = path.join(this.storageDir, hfFilename)
            fs.mkdirSync(path.dirname(absolutePath), { recursive: true })
            fs.writeFileSync(absolutePath, processedBuffer)
            return `/uploads/${hfFilename.replace(/\\/g, '/')}`
        }
    }

    /**
     * Saves banner buffer to HuggingFace and returns the accessible asset URL.
     */
    async saveBanner(userId, buffer, filename) {
        const ext = path.extname(filename) || '.png'
        const hfFilename = `banners/${userId}_${Date.now()}${ext}`
        const processedBuffer = await this.compressImage(buffer)
        
        try {
            return await hfStorage.uploadMedia(processedBuffer, hfFilename)
        } catch (e) {
            logger.error(`[MediaService] Gagal upload banner ${hfFilename} ke HF, fallback ke lokal`, e.message)
            // Fallback ke lokal jika gagal
            const absolutePath = path.join(this.storageDir, hfFilename)
            fs.mkdirSync(path.dirname(absolutePath), { recursive: true })
            fs.writeFileSync(absolutePath, processedBuffer)
            return `/uploads/${hfFilename.replace(/\\/g, '/')}`
        }
    }

    /**
     * Deletes a local media asset file or HuggingFace asset.
     */
    async deleteMedia(urlPath) {
        if (urlPath.includes('huggingface.co')) {
            try {
                const parts = urlPath.split('/resolve/main/')
                if (parts.length > 1) {
                    return await hfStorage.deleteMedia(parts[1])
                }
            } catch (e) {}
            return false
        }

        if (!urlPath.startsWith('/uploads/')) return false

        const relativePath = urlPath.replace('/uploads/', '')
        const absolutePath = path.join(this.storageDir, relativePath)

        try {
            if (fs.existsSync(absolutePath)) {
                fs.unlinkSync(absolutePath)
                return true
            }
        } catch {
            // failed to delete, ignore
        }
        return false
    }

    // ─────────────────────────────────────────────
    // BOT MEDIA PROCESSING API
    // ─────────────────────────────────────────────

    async toQuoteSticker(rawText, lqPercent = 0) {
        try {
            const cleanText = rawText.trim().toLowerCase()
            const lines = this.#wrapText(cleanText, 10)

            const maxVisualLen = Math.max(...lines.map(l => {
                return [...l].reduce((n, ch) => n + (ch.codePointAt(0) > 0x2000 ? 2 : 1), 0)
            }))

            let fontSize = Math.floor(420 / (maxVisualLen * 0.48))
            const maxVerticalFontSize = Math.floor(340 / (lines.length * 1.10))
            fontSize = Math.min(fontSize, maxVerticalFontSize)
            fontSize = Math.max(28, Math.min(105, fontSize))

            const lineSpacing = fontSize * 1.10
            const totalTextHeight = lines.length * lineSpacing
            const startY = (512 - totalTextHeight) / 2 + (fontSize * 0.82)

            const emojiMap = await prepareEmojiMap(cleanText)
            let svgContent = ''

            lines.forEach((line, i) => {
                const y = startY + (i * lineSpacing)
                svgContent += this.#renderLine(line, y, fontSize, {
                    x: 28,
                    textAnchor: 'start',
                    fontFamily: "'Arial Narrow', Arial, sans-serif",
                    fontWeight: 'normal',
                    fill: '#000000',
                    emojiMap,
                    letterSpacing: '-2px'
                })
            })

            const svg = Buffer.from(`<svg width="512" height="512" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">
                ${this.#getSvgFontStyle()}
                ${svgContent}
            </svg>`)

            let rawWebp = await sharp({
                create: { width: 512, height: 512, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 1 } }
            })
                .composite([{ input: svg, top: 0, left: 0 }])
                .webp({ quality: 95 })
                .toBuffer()

            if (lqPercent > 0) {
                rawWebp = await this.applyLowQualityImage(rawWebp, lqPercent)
            }

            if (sharp?.cache) sharp.cache(false)
            if (global.gc) global.gc()

            return await addExif(rawWebp)

        } catch (e) {
            logger.error('❌ toQuoteSticker error:', e.message)
            throw new Error('Gagal meracik stiker brat.')
        }
    }

    /**
     * Apply low-quality meme effect — cascaded JPEG compression (image)
     * lqPercent: 0 = original, 100 = maximum burik
     * Progressive compression: encode JPEG at low quality multiple times
     */
    async applyLowQualityImage(buffer, lqPercent) {
        if (!lqPercent || lqPercent <= 0) return buffer
        const pct = Math.min(100, Math.max(1, lqPercent))

        // Map 1-100% → JPEG quality 40→2 (non-linear, perceptually burik)
        // At 0% → quality 40 (subtle), at 100% → quality 2 (mega burik)
        const quality = Math.round(40 - (38 * (pct / 100)))
        // Scale down factor: at 100% we shrink to ~32px then back
        const scaleFactor = Math.max(0.0625, 1 - (pct / 100) * 0.9375) // 1.0 → 0.0625 (64px)
        const downSize  = Math.max(32, Math.round(512 * scaleFactor))

        // Pass 1: downscale + JPEG encode
        let buf = await sharp(buffer)
            .resize(downSize, downSize, { fit: 'fill' })
            .jpeg({ quality, mozjpeg: false })
            .toBuffer()

        // Pass 2 (for extra burik effect): re-encode at even lower quality
        if (pct >= 40) {
            const q2 = Math.max(1, quality - 5)
            buf = await sharp(buf).jpeg({ quality: q2 }).toBuffer()
        }

        // Scale back up to 512 (pixelated because no interpolation resampling)
        buf = await sharp(buf)
            .resize(512, 512, { fit: 'fill', kernel: 'nearest' })
            .webp({ quality: 75 })
            .toBuffer()

        return buf
    }

    /**
     * Apply low-quality effect to video via FFmpeg CRF degradation
     * lqPercent: 0 = original, 100 = maximum burik
     */
    async applyLowQualityVideo(inputPath, outputPath, lqPercent) {
        if (!lqPercent || lqPercent <= 0) return
        const pct = Math.min(100, Math.max(1, lqPercent))
        // CRF range 18 (good) → 51 (worst). At 100% → CRF 51
        const crf = Math.round(18 + (33 * (pct / 100)))
        // Scale down at high % values — pixelate effect
        const scaleSize = Math.max(64, Math.round(512 * (1 - (pct / 100) * 0.875)))
        const vfScale = `scale=${scaleSize}:${scaleSize}:flags=neighbor,scale=512:512:flags=neighbor`
        const ffmpegBin = getFfmpegPath()
        await execPromise(
            `${ffmpegBin} -y -i "${inputPath}" -vf "${vfScale}" -crf ${crf} -preset ultrafast -an "${outputPath}"`
        )
    }

    async toMemeSticker(bufferImage, topText = '', bottomText = '', noCrop = false, removeBg = false, lqPercent = 0) {
        try {
            if (removeBg) {
                bufferImage = await this.#executeRembg(bufferImage)
            }

            // Apply LQ degradation BEFORE compositing (affect base image only)
            if (lqPercent > 0) {
                bufferImage = await this.applyLowQualityImage(bufferImage, lqPercent)
            }

            const cleanTop = topText.trim().toUpperCase()
            const cleanBottom = bottomText.trim().toUpperCase()

            const topData = this.#processTextAdaptive(cleanTop, false)
            const bottomData = this.#processTextAdaptive(cleanBottom, true)

            const emojiMap = await prepareEmojiMap(cleanTop + ' ' + cleanBottom)
            let svgContent = ''

            topData.lines.forEach((line, i) => {
                const y = topData.startY + (i * topData.lineSpacing)
                svgContent += this.#renderLine(line, y, topData.fontSize, {
                    x: 256,
                    textAnchor: 'middle',
                    fontFamily: "Impact, 'Arial Narrow', sans-serif",
                    fontWeight: 'bold',
                    fill: 'white',
                    stroke: 'black',
                    strokeWidth: topData.fontSize > 45 ? '5' : (topData.fontSize > 28 ? '3.5' : '2.5'),
                    emojiMap,
                    letterSpacing: '0px'
                })
            })

            bottomData.lines.forEach((line, i) => {
                const y = bottomData.startY + (i * bottomData.lineSpacing)
                svgContent += this.#renderLine(line, y, bottomData.fontSize, {
                    x: 256,
                    textAnchor: 'middle',
                    fontFamily: "Impact, 'Arial Narrow', sans-serif",
                    fontWeight: 'bold',
                    fill: 'white',
                    stroke: 'black',
                    strokeWidth: bottomData.fontSize > 45 ? '5' : (bottomData.fontSize > 28 ? '3.5' : '2.5'),
                    emojiMap,
                    letterSpacing: '0px'
                })
            })

            const svg = Buffer.from(`<svg width="512" height="512" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">
                ${this.#getSvgFontStyle()}
                ${svgContent}
            </svg>`)

            const resizeOptions = noCrop
                ? { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } }
                : { fit: 'cover', position: 'center' }

            // LQ applied to base image already — use standard quality for final WebP
            const webpQuality = lqPercent > 0 ? Math.max(30, 85 - Math.round(lqPercent * 0.55)) : 85

            const rawWebp = await sharp(bufferImage)
                .resize(512, 512, resizeOptions)
                .composite([{ input: svg, top: 0, left: 0 }])
                .webp({ quality: webpQuality })
                .toBuffer()

            if (sharp?.cache) sharp.cache(false)
            if (global.gc) global.gc()

            return await addExif(rawWebp)

        } catch (e) {
            logger.error(e, '❌ toMemeSticker error')
            throw new Error('Gagal memproses stiker meme.')
        }
    }

    async getMediaDuration(filePath, ffmpegBin = getFfmpegPath()) {
        try {
            await execPromise(`${ffmpegBin} -i "${filePath}"`)
        } catch (err) {
            const stderr = err.stderr || ''
            const match = stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/)
            if (match) {
                const hours = parseFloat(match[1])
                const minutes = parseFloat(match[2])
                const seconds = parseFloat(match[3])
                return hours * 3600 + minutes * 60 + seconds
            }
        }
        return 5
    }

    async toAnimatedMemeSticker(bufferVideo, topText = '', bottomText = '', noCrop = false, removeBg = false, lqPercent = 0, speedMultiplier = 1.0, maxDuration = 6, autoFit = false) {
        const tmpDir = path.resolve('./storage/media/tmp')
        if (!fs.existsSync(tmpDir)) fs.mkdirSync(tmpDir, { recursive: true })

        const id = crypto.randomBytes(4).toString('hex')
        const isWebp = bufferVideo.length > 12 && bufferVideo.slice(8, 12).toString('ascii') === 'WEBP'

        let finalBufferVideo = bufferVideo
        let extension = 'mp4'

        if (isWebp) {
            extension = 'webp'
        }

        const inputPath = path.join(tmpDir, `${id}_in.${extension}`)
        const overlayPath = path.join(tmpDir, `${id}_overlay.png`)
        const outputPath = path.join(tmpDir, `${id}_out.webp`)

        const framesInDir = path.join(tmpDir, `${id}_frames_in`)
        const framesOutDir = path.join(tmpDir, `${id}_frames_out`)

        const ffmpegBin = getFfmpegPath()

        try {
            fs.writeFileSync(inputPath, finalBufferVideo)

            // 1. WhatsApp Mobile Duration Enforcement (Strictly <= 6.0s)
            const rawDuration = await this.getMediaDuration(inputPath, ffmpegBin)
            const MOBILE_MAX_DURATION = 6.0
            let effectiveSpeed = speedMultiplier && speedMultiplier > 0 ? speedMultiplier : 1.0
            let effectiveDuration = Math.min(MOBILE_MAX_DURATION, Math.max(1.0, Number(maxDuration) || MOBILE_MAX_DURATION))

            if (autoFit && rawDuration > MOBILE_MAX_DURATION) {
                effectiveSpeed = Math.min(10.0, (rawDuration / MOBILE_MAX_DURATION) * effectiveSpeed)
                effectiveDuration = MOBILE_MAX_DURATION
                logger.info(`⚡ [StickerAutoFit] Sped up ${rawDuration.toFixed(1)}s video by ${effectiveSpeed.toFixed(2)}x to fit mobile limit (6.0s)`)
            }

            // 2. Text Overlay (Only synthesize and composite if text is provided)
            const cleanTop = topText.trim().toUpperCase()
            const cleanBottom = bottomText.trim().toUpperCase()
            const hasText = Boolean(cleanTop || cleanBottom)

            if (hasText) {
                const topData = this.#processTextAdaptive(cleanTop, false)
                const bottomData = this.#processTextAdaptive(cleanBottom, true)

                const emojiMap = await prepareEmojiMap(cleanTop + ' ' + cleanBottom)
                let svgContent = ''

                topData.lines.forEach((line, i) => {
                    const y = topData.startY + (i * topData.lineSpacing)
                    svgContent += this.#renderLine(line, y, topData.fontSize, {
                        x: 256,
                        textAnchor: 'middle',
                        fontFamily: "Impact, 'Arial Narrow', sans-serif",
                        fontWeight: 'bold',
                        fill: 'white',
                        stroke: 'black',
                        strokeWidth: topData.fontSize > 45 ? '5' : (topData.fontSize > 28 ? '3.5' : '2.5'),
                        emojiMap,
                        letterSpacing: '0px'
                    })
                })

                bottomData.lines.forEach((line, i) => {
                    const y = bottomData.startY + (i * bottomData.lineSpacing)
                    svgContent += this.#renderLine(line, y, bottomData.fontSize, {
                        x: 256,
                        textAnchor: 'middle',
                        fontFamily: "Impact, 'Arial Narrow', sans-serif",
                        fontWeight: 'bold',
                        fill: 'white',
                        stroke: 'black',
                        strokeWidth: bottomData.fontSize > 45 ? '5' : (bottomData.fontSize > 28 ? '3.5' : '2.5'),
                        emojiMap,
                        letterSpacing: '0px'
                    })
                })

                const svg = Buffer.from(`<svg width="512" height="512" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">
                    ${this.#getSvgFontStyle()}
                    ${svgContent}
                </svg>`)

                const overlayPng = await sharp({
                    create: { width: 512, height: 512, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } }
                })
                    .composite([{ input: svg, top: 0, left: 0 }])
                    .png()
                    .toBuffer()

                fs.writeFileSync(overlayPath, overlayPng)
            }

            let ffmpegInputArgs = `-i "${inputPath}"`

            if (removeBg) {
                logger.info(`🔥 [Siksa CPU] Memulai proses pemecahan frame video/gif (max ${effectiveDuration}s)...`)
                fs.mkdirSync(framesInDir, { recursive: true })
                fs.mkdirSync(framesOutDir, { recursive: true })

                const speedFrameFilter = (effectiveSpeed && effectiveSpeed > 0 && effectiveSpeed !== 1)
                    ? `setpts=${(1 / effectiveSpeed).toFixed(4)}*PTS,`
                    : ''
                const rmbgFps = 12
                await execPromise(`${ffmpegBin} -i "${inputPath}" -t ${effectiveDuration} -vf "${speedFrameFilter}fps=${rmbgFps}" "${path.join(framesInDir, '%04d.png')}"`)

                logger.info('🔥 [Siksa CPU] Menembak modul "rembg p" untuk memproses massal seluruh frame...')
                try {
                    const pythonCmd = process.env.PYTHON_CMD || 'python3'
                    await execPromise(`"${pythonCmd}" -m rembg p "${framesInDir}" "${framesOutDir}"`)
                } catch (err) {
                    logger.warn('⚠️ [Rembg Animated Local Failed, falling back to Remote API]: ' + err.message)
                    try {
                        const { Client } = await import('@gradio/client')
                        const app = await Client.connect('KenjieDec/RemBG')
                        const axios = (await import('axios')).default

                        const files = fs.readdirSync(framesInDir).filter(f => f.endsWith('.png')).sort()
                        const concurrencyLimit = 5
                        for (let i = 0; i < files.length; i += concurrencyLimit) {
                            const chunk = files.slice(i, i + concurrencyLimit)
                            await Promise.all(chunk.map(async (file) => {
                                const localFrameIn = path.join(framesInDir, file)
                                const localFrameOut = path.join(framesOutDir, file)
                                const frameBuf = fs.readFileSync(localFrameIn)
                                const blob = new Blob([frameBuf], { type: 'image/png' })
                                const result = await app.predict('/inference', [
                                    blob,
                                    'u2net',
                                    0,
                                    0
                                ])
                                const outImage = result.data[0]
                                if (!outImage || !outImage.url) {
                                    throw new Error(`Gagal memproses frame ${file}`)
                                }
                                const response = await axios.get(outImage.url, { responseType: 'arraybuffer' })
                                fs.writeFileSync(localFrameOut, Buffer.from(response.data))
                            }))
                        }
                    } catch (remoteErr) {
                        logger.error(remoteErr, '❌ [Rembg Animated Remote Error]')
                        throw new Error('Gagal mengeksekusi penghapusan latar belakang animasi (lokal & remote).')
                    }
                }

                ffmpegInputArgs = `-framerate 12 -i "${path.join(framesOutDir, '%04d.png')}"`
            }

            // 3. Multi-Pass Adaptive Compression Engine
            // Strictly target <= 850 KB (well under the 1,000,000 bytes WhatsApp Mobile ceiling)
            const MAX_MOBILE_BYTES = 850 * 1024
            const compressionProfiles = [
                { fps: 16, quality: 45, desc: 'P1-HighFluidity' },
                { fps: 14, quality: 32, desc: 'P2-Balanced' },
                { fps: 12, quality: 22, desc: 'P3-Compact' },
                { fps: 10, quality: 15, desc: 'P4-Aggressive' },
                { fps: 10, quality: 10, scale: 448, desc: 'P5-UltraMobile' }
            ]

            let lqFilter = ''
            const qScale = lqPercent > 0 ? (100 - Math.min(90, Math.max(10, lqPercent))) / 100 : 1.0
            if (lqPercent > 0) {
                const pct = Math.min(100, Math.max(1, lqPercent))
                const scaleDown = Math.max(32, Math.round(512 * (1 - (pct / 100) * 0.9375)))
                lqFilter = `,scale=${scaleDown}:${scaleDown}:flags=neighbor,scale=512:512:flags=neighbor`
            }

            let finalWebpBuffer = null

            for (let i = 0; i < compressionProfiles.length; i++) {
                const prof = compressionProfiles[i]
                const targetFps = removeBg ? 12 : prof.fps
                const targetQuality = Math.max(5, Math.round(prof.quality * qScale))
                const targetScale = prof.scale || 512

                const speedFilter = (effectiveSpeed && effectiveSpeed > 0 && effectiveSpeed !== 1 && !removeBg)
                    ? `setpts=${(1 / effectiveSpeed).toFixed(4)}*PTS,`
                    : ''

                let scaleAndPad = ''
                if (noCrop) {
                    scaleAndPad = `scale=${targetScale}:${targetScale}:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000`
                } else if (targetScale !== 512) {
                    scaleAndPad = `scale=${targetScale}:${targetScale}:force_original_aspect_ratio=increase,crop=${targetScale}:${targetScale},pad=512:512:(512-${targetScale})/2:(512-${targetScale})/2:color=0x00000000`
                } else {
                    scaleAndPad = `scale=512:512:force_original_aspect_ratio=increase,crop=512:512`
                }

                const videoFilter = `${speedFilter}${scaleAndPad},fps=${targetFps},format=rgba`

                let filterArg = ''
                let currentInputArgs = ''
                if (hasText) {
                    filterArg = `-filter_complex "[0:v]${videoFilter}${lqFilter}[bg]; [bg][1:v]overlay=0:0"`
                    currentInputArgs = `${ffmpegInputArgs} -i "${overlayPath}"`
                } else {
                    filterArg = `-filter_complex "[0:v]${videoFilter}${lqFilter}"`
                    currentInputArgs = ffmpegInputArgs
                }

                const passOutputPath = path.join(tmpDir, `${id}_out_p${i}.webp`)
                try {
                    const encodeCmd = `${ffmpegBin} ${currentInputArgs} ${filterArg} -vcodec libwebp -lossless 0 -compression_level 6 -q:v ${targetQuality} -loop 0 -preset default -an -vsync 0 -t ${effectiveDuration} "${passOutputPath}" -y`
                    await execPromise(encodeCmd)

                    if (fs.existsSync(passOutputPath)) {
                        const passSize = fs.statSync(passOutputPath).size
                        logger.info(`[StickerOptimizer] ${prof.desc} (fps: ${targetFps}, q: ${targetQuality}, scale: ${targetScale}) -> ${(passSize / 1024).toFixed(1)} KB (target <= 850 KB)`)

                        if (passSize <= MAX_MOBILE_BYTES || i === compressionProfiles.length - 1) {
                            finalWebpBuffer = fs.readFileSync(passOutputPath)
                            break
                        }
                    }
                } catch (passErr) {
                    logger.warn(`[StickerOptimizer] Pass ${i} warning: ${passErr.message}`)
                } finally {
                    if (fs.existsSync(passOutputPath)) {
                        try { fs.unlinkSync(passOutputPath) } catch (_) {}
                    }
                }
            }

            if (!finalWebpBuffer) {
                throw new Error('Gagal menghasilkan buffer animasi WebP.')
            }

            return await addExif(finalWebpBuffer)

        } catch (e) {
            logger.error(e, '❌ toAnimatedMemeSticker error')
            throw new Error('Gagal mengeksekusi animasi stiker meme.')
        } finally {
            if (fs.existsSync(inputPath)) fs.unlinkSync(inputPath)
            if (fs.existsSync(overlayPath)) fs.unlinkSync(overlayPath)
            if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath)

            if (fs.existsSync(framesInDir)) fs.rmSync(framesInDir, { recursive: true, force: true })
            if (fs.existsSync(framesOutDir)) fs.rmSync(framesOutDir, { recursive: true, force: true })

            if (sharp?.cache) sharp.cache(false)
            if (global.gc) global.gc()
        }
    }



    async boostMediaVolume(buffer, ext = 'mp4', volumeMultiplier = 2.0) {
        let inputPath, outputPath
        try {
            const tmpDir = path.resolve('./storage/media/tmp')
            if (!fs.existsSync(tmpDir)) fs.mkdirSync(tmpDir, { recursive: true })

            const id = crypto.randomBytes(4).toString('hex')
            inputPath = path.join(tmpDir, `${id}_in.${ext}`)
            outputPath = path.join(tmpDir, `${id}_out.${ext}`)

            fs.writeFileSync(inputPath, buffer)

            const ffmpegBin = getFfmpegPath()
            const vcodec = ext === 'mp4' ? '-vcodec copy' : ''
            await execPromise(`${ffmpegBin} -y -i "${inputPath}" ${vcodec} -af "volume=${volumeMultiplier}" "${outputPath}"`)

            return fs.readFileSync(outputPath)
        } catch (err) {
            logger.error('❌ [FFmpeg] Boost Volume Error:', err.message)
            return buffer
        } finally {
            try {
                if (inputPath && fs.existsSync(inputPath)) fs.unlinkSync(inputPath)
                if (outputPath && fs.existsSync(outputPath)) fs.unlinkSync(outputPath)
            } catch (e) { }
        }
    }

    async convertToPlayableMp4(buffer) {
        let inputPath, outputPath
        try {
            const tmpDir = path.resolve('./storage/media/tmp')
            if (!fs.existsSync(tmpDir)) fs.mkdirSync(tmpDir, { recursive: true })

            const id = crypto.randomBytes(4).toString('hex')
            inputPath = path.join(tmpDir, `${id}_raw_in.mp4`)
            outputPath = path.join(tmpDir, `${id}_playable_out.mp4`)

            fs.writeFileSync(inputPath, buffer)

            const ffmpegBin = getFfmpegPath()
            // Transcode to H.264 + AAC + yuv420p + faststart for 100% WhatsApp compatibility across Android, iOS & Web
            const ffmpegCmd = `${ffmpegBin} -y -i "${inputPath}" -c:v libx264 -pix_fmt yuv420p -preset ultrafast -c:a aac -b:a 128k -movflags +faststart "${outputPath}"`
            await execPromise(ffmpegCmd)

            if (fs.existsSync(outputPath) && fs.statSync(outputPath).size > 0) {
                logger.info(`✅ [FFmpeg] Transcoding video to playable H.264 MP4 completed (${fs.statSync(outputPath).size} bytes)`)
                return fs.readFileSync(outputPath)
            }
            return buffer
        } catch (err) {
            logger.warn(`⚠️ [FFmpeg] Transcode to MP4 failed, returning original buffer: ${err.message}`)
            return buffer
        } finally {
            try {
                if (inputPath && fs.existsSync(inputPath)) fs.unlinkSync(inputPath)
                if (outputPath && fs.existsSync(outputPath)) fs.unlinkSync(outputPath)
            } catch (e) { }
        }
    }
}

export const mediaService = new MediaService()
export default mediaService