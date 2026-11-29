import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'fs'
import path from 'path'
import { execSync } from 'child_process'
import mediaService, { getFfmpegPath } from '../src/services/media.js'
import webpmux from 'node-webpmux'

test('Sticker Mobile Optimization Test Suite', async (t) => {
    const tmpDir = path.resolve('./storage/media/tmp')
    if (!fs.existsSync(tmpDir)) fs.mkdirSync(tmpDir, { recursive: true })

    const ffmpegBin = getFfmpegPath()

    // Create synthetic test videos
    const testVideoLong = path.join(tmpDir, 'test_mobile_long.mp4')
    const testVideoMotion = path.join(tmpDir, 'test_mobile_motion.mp4')

    execSync(`${ffmpegBin} -f lavfi -i "testsrc=duration=10:size=320x240:rate=20" -c:v libx264 -pix_fmt yuv420p "${testVideoLong}" -y`)
    execSync(`${ffmpegBin} -f lavfi -i "mandelbrot=size=400x400:rate=25" -t 5 -c:v libx264 -pix_fmt yuv420p "${testVideoMotion}" -y`)

    const longBuffer = fs.readFileSync(testVideoLong)
    const motionBuffer = fs.readFileSync(testVideoMotion)

    await t.test('1. Mobile Duration Clamp: 10s video is strictly clamped to <= 6.0 seconds', async () => {
        const stickerBuffer = await mediaService.toAnimatedMemeSticker(
            longBuffer,
            'TEST TOP',
            'TEST BOTTOM',
            false,
            false,
            0,
            1.0,
            6
        )

        assert.ok(stickerBuffer instanceof Buffer, 'Should return Buffer')
        assert.ok(stickerBuffer.length > 0, 'Buffer should not be empty')

        // Verify with node-webpmux image load
        const img = new webpmux.Image()
        await img.load(stickerBuffer)
        assert.ok(img.hasAnim, 'Sticker must have animation chunk')

        // Calculate total animation duration in milliseconds
        const testWebpPath = path.join(tmpDir, 'test_duration_check.webp')
        fs.writeFileSync(testWebpPath, stickerBuffer)
        const duration = await mediaService.getMediaDuration(testWebpPath, ffmpegBin)
        if (fs.existsSync(testWebpPath)) fs.unlinkSync(testWebpPath)

        assert.ok(duration <= 6.2, `Sticker duration should be <= 6.2s, got ${duration}s`)
    })

    await t.test('2. Mobile Size Ceiling: High-motion complex video stays strictly under 950 KB with EXIF', async () => {
        const stickerBuffer = await mediaService.toAnimatedMemeSticker(
            motionBuffer,
            'HIGH MOTION',
            'COMPRESSION TEST',
            false,
            false,
            0,
            1.0,
            6
        )

        assert.ok(stickerBuffer instanceof Buffer, 'Should return Buffer')
        // Mobile limit is 1,000,000 bytes; our optimizer targets < 850 KB, max 950 KB
        const MAX_SAFE_CEILING = 950 * 1024
        assert.ok(
            stickerBuffer.length <= MAX_SAFE_CEILING,
            `Sticker size (${(stickerBuffer.length / 1024).toFixed(1)} KB) must be <= 950 KB for WhatsApp Mobile playback`
        )

        // Verify EXIF metadata is present
        const img = new webpmux.Image()
        await img.load(stickerBuffer)
        assert.ok(img.exif && img.exif.length > 0, 'Should have EXIF chunk attached')
    })

    await t.test('3. Auto-Fit (--fit): Video longer than 6s is accelerated to fit 6.0s duration', async () => {
        const stickerBuffer = await mediaService.toAnimatedMemeSticker(
            longBuffer,
            'AUTOFIT',
            'SPEEDUP',
            false,
            false,
            0,
            1.0,
            6,
            true // autoFit enabled
        )

        assert.ok(stickerBuffer instanceof Buffer)
        assert.ok(stickerBuffer.length <= 950 * 1024, 'Auto-fit sticker must also obey mobile size ceiling')

        const testWebpPath = path.join(tmpDir, 'test_autofit_check.webp')
        fs.writeFileSync(testWebpPath, stickerBuffer)
        const duration = await mediaService.getMediaDuration(testWebpPath, ffmpegBin)
        if (fs.existsSync(testWebpPath)) fs.unlinkSync(testWebpPath)

        assert.ok(duration <= 6.2, `Auto-fit sticker duration should be <= 6.2s, got ${duration}s`)
    })

    await t.test('4. Low-Quality Mode (--lq): Reduces quality and file size rather than increasing it', async () => {
        const standardSticker = await mediaService.toAnimatedMemeSticker(
            motionBuffer,
            '',
            '',
            false,
            false,
            0,
            1.0,
            3
        )

        const lqSticker = await mediaService.toAnimatedMemeSticker(
            motionBuffer,
            '',
            '',
            false,
            false,
            70, // 70% low quality
            1.0,
            3
        )

        assert.ok(
            lqSticker.length <= standardSticker.length,
            `LQ sticker size (${lqSticker.length}) should be <= standard sticker size (${standardSticker.length})`
        )
    })

    // Clean up synthetic media files
    if (fs.existsSync(testVideoLong)) fs.unlinkSync(testVideoLong)
    if (fs.existsSync(testVideoMotion)) fs.unlinkSync(testVideoMotion)
})
