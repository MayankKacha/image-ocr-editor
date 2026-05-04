/**
 * Image OCR Text Editor — Main Application
 * Uses Tesseract.js for OCR and Fabric.js for interactive canvas editing.
 */

(function () {
    'use strict';

    // ========== DOM References ==========
    const $ = (sel) => document.querySelector(sel);
    const uploadSection = $('#upload-section');
    const uploadArea = $('#upload-area');
    const fileInput = $('#file-input');
    const progressOverlay = $('#progress-overlay');
    const progressBar = $('#progress-bar');
    const progressPercent = $('#progress-percent');
    const progressTitle = $('#progress-title');
    const progressStatus = $('#progress-status');
    const editorSection = $('#editor-section');
    const btnExport = $('#btn-export');
    const btnReset = $('#btn-reset');

    // Properties panel
    const textProperties = $('#text-properties');
    const noSelection = $('#no-selection');
    const propFont = $('#prop-font');
    const propSize = $('#prop-size');
    const propColor = $('#prop-color');
    const propColorHex = $('#prop-color-hex');
    const propText = $('#prop-text');
    const btnBold = $('#btn-bold');
    const btnItalic = $('#btn-italic');
    const btnUnderline = $('#btn-underline');
    const btnSizeUp = $('#btn-size-up');
    const btnSizeDown = $('#btn-size-down');
    const textList = $('#text-list');
    const textCount = $('#text-count');

    // Zoom controls
    const btnZoomIn = $('#btn-zoom-in');
    const btnZoomOut = $('#btn-zoom-out');
    const btnZoomLevel = $('#btn-zoom-level');
    const ZOOM_MIN = 0.2;
    const ZOOM_MAX = 8;
    const ZOOM_STEP = 1.2;

    // ========== State ==========
    let fabricCanvas = null;
    let originalImageData = null; // Hidden canvas with original image for color sampling
    let textObjects = []; // Track all text objects on canvas

    // ========== Upload Handling ==========
    uploadArea.addEventListener('click', () => fileInput.click());
    uploadArea.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') fileInput.click();
    });

    fileInput.addEventListener('change', (e) => {
        if (e.target.files[0]) handleFile(e.target.files[0]);
    });

    // Drag & Drop
    uploadArea.addEventListener('dragover', (e) => {
        e.preventDefault();
        uploadArea.classList.add('drag-over');
    });
    uploadArea.addEventListener('dragleave', () => {
        uploadArea.classList.remove('drag-over');
    });
    uploadArea.addEventListener('drop', (e) => {
        e.preventDefault();
        uploadArea.classList.remove('drag-over');
        if (e.dataTransfer.files[0]) handleFile(e.dataTransfer.files[0]);
    });

    // Clipboard paste
    document.addEventListener('paste', (e) => {
        const items = e.clipboardData?.items;
        if (!items) return;
        for (const item of items) {
            if (item.type.startsWith('image/')) {
                handleFile(item.getAsFile());
                break;
            }
        }
    });

    // Reset button
    btnReset.addEventListener('click', () => {
        editorSection.style.display = 'none';
        uploadSection.style.display = 'flex';
        btnExport.style.display = 'none';
        btnReset.style.display = 'none';
        if (fabricCanvas) {
            fabricCanvas.dispose();
            fabricCanvas = null;
        }
        originalImageData = null;
        textObjects = [];
        if (btnZoomLevel) btnZoomLevel.textContent = '100%';
        textList.innerHTML = '';
        textCount.textContent = '0';
        fileInput.value = '';
    });

    // ========== File Processing ==========
    function handleFile(file) {
        if (!file.type.startsWith('image/')) return;
        const reader = new FileReader();
        reader.onload = (e) => processImage(e.target.result);
        reader.readAsDataURL(file);
    }

    async function processImage(dataUrl) {
        showProgress();
        updateProgress('Loading image...', 'Preparing image for analysis', 5);

        // Load image to get dimensions
        const img = await loadImage(dataUrl);
        originalImageData = createOffscreenCanvas(img);

        updateProgress('Initializing OCR...', 'Loading Tesseract.js engine', 10);

        // Build a contrast-stretched grayscale version for OCR. Faded ink and
        // uneven lighting (a common receipt-photo problem) confuse Tesseract;
        // auto-levelling makes glyphs crisper without altering the image we
        // use for color sampling and display.
        const ocrImageUrl = buildOcrImage(originalImageData);

        let worker = null;
        try {
            worker = await Tesseract.createWorker('eng', 1, {
                logger: (m) => {
                    if (m.status === 'recognizing text') {
                        const pct = Math.round(10 + m.progress * 70);
                        updateProgress('Recognizing text...', `Processing: ${Math.round(m.progress * 100)}%`, pct);
                    }
                }
            });
            // PSM 4 = single column of text of variable sizes. Better fit
            // for receipts than PSM 6 (uniform block) because receipt lines
            // vary in size and indent. Whitelist disallows guillemets and
            // other stray Unicode that Tesseract sometimes emits in place of
            // ":" "." "-" — those were the "« # b0925" style glitches.
            await worker.setParameters({
                tessedit_pageseg_mode: '4',
                tessedit_char_whitelist:
                    'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz' +
                    '0123456789' +
                    ' .,:;\\-_/\\\\()[]{}&@#$%*+=!?\'"' +
                    '<>|~`^' +
                    '₹€£'
            });
            const result = await worker.recognize(ocrImageUrl);

            updateProgress('Analyzing styles...', 'Detecting colors and font sizes', 85);

            console.log('OCR result data keys:', Object.keys(result.data));
            console.log('Lines count:', result.data.lines?.length);
            console.log('Words count:', result.data.words?.length);
            if (result.data.lines?.[0]) {
                console.log('First line sample:', JSON.stringify(result.data.lines[0]).substring(0, 300));
            }

            // Group words into lines for better editing experience
            const lines = groupWordsIntoLines(result.data.words, result.data.lines);
            console.log('Grouped lines:', lines.length, lines.map(l => l.text));

            updateProgress('Building editor...', 'Creating interactive text overlays', 95);

            // Show editor BEFORE measuring container (so it has dimensions)
            showEditor();

            // Initialize editor
            await initEditor(img, lines);

            hideProgress();
        } catch (err) {
            console.error('OCR Error:', err);
            hideProgress();
            alert('Error processing image. Please try another image.');
        } finally {
            if (worker) {
                try { await worker.terminate(); } catch (_) { /* ignore */ }
            }
        }
    }

    // OCR preprocessing pipeline:
    //   1. Grayscale + auto-levels (5th–95th percentile contrast stretch).
    //   2. Otsu binarization → hard black-and-white. Tesseract is trained
    //      on binary input and recovers significantly more characters from
    //      gappy thermal-printed receipts when given a clean B/W image.
    //   3. Conditional 2× upscale for small images. Tesseract benchmarks
    //      best when glyphs are ~30+ pixels tall; a 2× nearest-neighbour
    //      upscale on a binary image keeps edges sharp.
    function buildOcrImage(src) {
        const { ctx, width, height } = src;
        const data = ctx.getImageData(0, 0, width, height).data;
        const total = data.length / 4;

        // 1. Histogram for auto-levels
        const hist = new Uint32Array(256);
        for (let i = 0; i < data.length; i += 4) {
            const lum = (data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114) | 0;
            hist[lum]++;
        }
        let low = 0, high = 255, cum = 0, gotLow = false, gotHigh = false;
        const lowTarget = total * 0.05;
        const highTarget = total * 0.95;
        for (let i = 0; i < 256; i++) {
            cum += hist[i];
            if (!gotLow && cum >= lowTarget) { low = i; gotLow = true; }
            if (!gotHigh && cum >= highTarget) { high = i; gotHigh = true; break; }
        }
        if (high <= low) { low = 0; high = 255; }
        const range = high - low;

        // 2. Stretched grayscale buffer + new histogram for Otsu
        const stretched = new Uint8Array(total);
        const stretchedHist = new Uint32Array(256);
        for (let i = 0, p = 0; i < data.length; i += 4, p++) {
            const lum = data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114;
            let v = ((lum - low) / range) * 255;
            if (v < 0) v = 0; else if (v > 255) v = 255;
            v = v | 0;
            stretched[p] = v;
            stretchedHist[v]++;
        }

        // 3. Otsu's threshold (between-class variance maximisation)
        let sum = 0;
        for (let i = 0; i < 256; i++) sum += i * stretchedHist[i];
        let sumB = 0, wB = 0, maxVar = 0, threshold = 128;
        for (let t = 0; t < 256; t++) {
            wB += stretchedHist[t];
            if (wB === 0) continue;
            const wF = total - wB;
            if (wF === 0) break;
            sumB += t * stretchedHist[t];
            const mB = sumB / wB;
            const mF = (sum - sumB) / wF;
            const v = wB * wF * (mB - mF) * (mB - mF);
            if (v > maxVar) { maxVar = v; threshold = t; }
        }

        // 4. Binarize
        const out = new Uint8ClampedArray(data.length);
        for (let p = 0; p < total; p++) {
            const v = stretched[p] < threshold ? 0 : 255;
            const idx = p * 4;
            out[idx] = out[idx + 1] = out[idx + 2] = v;
            out[idx + 3] = 255;
        }

        const baseCanvas = document.createElement('canvas');
        baseCanvas.width = width;
        baseCanvas.height = height;
        baseCanvas.getContext('2d').putImageData(new ImageData(out, width, height), 0, 0);

        // 5. Optional 2× upscale for small images
        const upscale = Math.max(width, height) < 1500 ? 2 : 1;
        if (upscale === 1) return baseCanvas.toDataURL('image/png');

        const scaled = document.createElement('canvas');
        scaled.width = width * upscale;
        scaled.height = height * upscale;
        const sctx = scaled.getContext('2d');
        sctx.imageSmoothingEnabled = false;
        sctx.drawImage(baseCanvas, 0, 0, scaled.width, scaled.height);
        return scaled.toDataURL('image/png');
    }

    // ========== Image Utilities ==========
    function loadImage(src) {
        return new Promise((resolve, reject) => {
            const img = new Image();
            img.crossOrigin = 'anonymous';
            img.onload = () => resolve(img);
            img.onerror = reject;
            img.src = src;
        });
    }

    function createOffscreenCanvas(img) {
        const canvas = document.createElement('canvas');
        canvas.width = img.naturalWidth;
        canvas.height = img.naturalHeight;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(img, 0, 0);
        return { canvas, ctx, width: img.naturalWidth, height: img.naturalHeight };
    }

    // Quantized-color mode of an array of [r,g,b] pixels.
    // Bins pixels into 16-step buckets and returns the average color of the
    // most populous bucket. Mode beats mean for backgrounds because mixed
    // edge regions (e.g. paper + wood) produce a misleading average tint;
    // the dominant cluster is what the human eye reads as "the background".
    function dominantColor(pixels) {
        if (pixels.length === 0) return { r: 255, g: 255, b: 255 };
        const bins = new Map();
        const binSize = 16;
        for (const [r, g, b] of pixels) {
            const key = (r >> 4) * 256 + (g >> 4) * 16 + (b >> 4);
            let bin = bins.get(key);
            if (!bin) { bin = { r: 0, g: 0, b: 0, n: 0 }; bins.set(key, bin); }
            bin.r += r; bin.g += g; bin.b += b; bin.n++;
        }
        let best = null;
        for (const bin of bins.values()) {
            if (!best || bin.n > best.n) best = bin;
        }
        return {
            r: Math.round(best.r / best.n),
            g: Math.round(best.g / best.n),
            b: Math.round(best.b / best.n)
        };
    }

    // ========== Line Grouping ==========
    function isGarbageText(text) {
        if (!text || text.length < 2) return true;
        const alphaNum = text.replace(/[^a-zA-Z0-9]/g, '');
        if (alphaNum.length < 3) return true;
        // If text is short and mostly symbols, it's garbage
        if (text.length < 8 && alphaNum.length / text.length < 0.4) return true;
        if (/^[\s\-—_|.,:;!?()\[\]{}]+$/.test(text)) return true;
        return false;
    }

    function groupWordsIntoLines(words, lines) {
        // Try using Tesseract's line data first
        if (lines && lines.length > 0) {
            const grouped = lines
                .filter(line => {
                    const t = (line.text || '').trim();
                    return !isGarbageText(t);
                })
                .map(line => ({
                    text: (line.text || '').trim(),
                    bbox: line.bbox,
                    words: line.words || []
                }));
            if (grouped.length > 0) return grouped;
        }

        // Fallback: group words into lines by Y-position proximity
        if (!words || words.length === 0) return [];

        const validWords = words.filter(w => (w.text || '').trim().length > 0);
        if (validWords.length === 0) return [];

        // Sort by Y then X position
        validWords.sort((a, b) => a.bbox.y0 - b.bbox.y0 || a.bbox.x0 - b.bbox.x0);

        const lineGroups = [];
        let currentLine = [validWords[0]];

        for (let i = 1; i < validWords.length; i++) {
            const w = validWords[i];
            const prev = currentLine[currentLine.length - 1];
            const lineHeight = prev.bbox.y1 - prev.bbox.y0;
            if (Math.abs(w.bbox.y0 - prev.bbox.y0) < lineHeight * 0.5) {
                currentLine.push(w);
            } else {
                lineGroups.push(currentLine);
                currentLine = [w];
            }
        }
        lineGroups.push(currentLine);

        return lineGroups.map(group => {
            const text = group.map(w => w.text.trim()).join(' ');
            const bbox = {
                x0: Math.min(...group.map(w => w.bbox.x0)),
                y0: Math.min(...group.map(w => w.bbox.y0)),
                x1: Math.max(...group.map(w => w.bbox.x1)),
                y1: Math.max(...group.map(w => w.bbox.y1))
            };
            return { text, bbox, words: group };
        }).filter(line => !isGarbageText(line.text));
    }

    // ========== Color Sampling ==========
    // Crops the bbox plus a small margin and returns the local pixel buffer
    // along with edge pixels (the strip just inside the margin), which we
    // treat as the "local background" for that text line. Pulling a margin
    // makes edge sampling robust even when Tesseract's bbox hugs the glyphs
    // tightly.
    function readBboxRegion(bbox) {
        const { ctx, width, height } = originalImageData;
        const bboxH = bbox.y1 - bbox.y0;
        const margin = Math.max(2, Math.round(bboxH * 0.25));

        const x0 = Math.max(0, Math.floor(bbox.x0) - margin);
        const y0 = Math.max(0, Math.floor(bbox.y0) - margin);
        const x1 = Math.min(width, Math.ceil(bbox.x1) + margin);
        const y1 = Math.min(height, Math.ceil(bbox.y1) + margin);
        const w = x1 - x0;
        const h = y1 - y0;
        if (w <= 0 || h <= 0) return null;

        const data = ctx.getImageData(x0, y0, w, h).data;

        // Inner bbox coords inside the cropped region.
        const ix0 = Math.floor(bbox.x0) - x0;
        const iy0 = Math.floor(bbox.y0) - y0;
        const ix1 = Math.ceil(bbox.x1) - x0;
        const iy1 = Math.ceil(bbox.y1) - y0;

        const edgePixels = [];
        for (let py = 0; py < h; py++) {
            for (let px = 0; px < w; px++) {
                // Pixels OUTSIDE the inner bbox are the local background strip.
                if (px < ix0 || px >= ix1 || py < iy0 || py >= iy1) {
                    const idx = (py * w + px) * 4;
                    edgePixels.push([data[idx], data[idx + 1], data[idx + 2]]);
                }
            }
        }

        return { data, w, h, ix0, iy0, ix1, iy1, edgePixels };
    }

    function sampleBackgroundColor(bbox) {
        const region = readBboxRegion(bbox);
        if (!region || region.edgePixels.length === 0) return 'rgb(255, 255, 255)';
        const { r, g, b } = dominantColor(region.edgePixels);
        return `rgb(${r}, ${g}, ${b})`;
    }

    function sampleTextColor(bbox) {
        const region = readBboxRegion(bbox);
        if (!region) return '#000000';

        const { data, w, ix0, iy0, ix1, iy1, edgePixels } = region;

        // Local background = dominant color in the margin strip.
        const bg = dominantColor(edgePixels.length ? edgePixels : [[255, 255, 255]]);

        // Score every pixel inside the inner bbox by color distance from bg.
        // Glyph pixels live the farthest from bg; the top fraction is text.
        const inner = [];
        for (let py = iy0; py < iy1; py++) {
            for (let px = ix0; px < ix1; px++) {
                const idx = (py * w + px) * 4;
                const r = data[idx], g = data[idx + 1], b = data[idx + 2];
                const dr = r - bg.r, dg = g - bg.g, db = b - bg.b;
                inner.push({ r, g, b, dist: dr * dr + dg * dg + db * db });
            }
        }
        if (inner.length === 0) return '#000000';

        inner.sort((a, b) => b.dist - a.dist);
        const topN = Math.max(1, Math.floor(inner.length * 0.15));
        const textPixels = inner.slice(0, topN).map(p => [p.r, p.g, p.b]);

        // Mode of top-distance pixels — ignores stray outliers (e.g. a
        // single bright speckle inside the bbox).
        const { r, g, b } = dominantColor(textPixels);
        return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`;
    }

    // ========== Font Detection Heuristic ==========
    function detectFontType(bbox) {
        // Simple heuristic: check aspect ratio and pixel density
        // Serif fonts tend to have more high-frequency detail
        // For now, default to sans-serif as it's more common
        const height = bbox.y1 - bbox.y0;
        const width = bbox.x1 - bbox.x0;

        // Very rough heuristic
        if (height > 30) {
            return 'Inter'; // Larger text often uses clean sans-serif
        }
        return 'Inter';
    }

    // Binary-searches for the largest fontSize whose rendered text height
    // (ascent + descent measured by canvas) is <= targetH. Replaces the
    // previous bbox.height * 0.78 heuristic which made overlays render
    // visibly smaller than the original glyphs.
    const _measureCtx = document.createElement('canvas').getContext('2d');
    function fitFontSizeByHeight(fontFamily, targetH, text) {
        const sample = (text && text.trim()) || 'Hxgpyq';
        let lo = 6, hi = 400;
        while (lo < hi) {
            const mid = (lo + hi + 1) >> 1;
            _measureCtx.font = `${mid}px "${fontFamily}", sans-serif`;
            const m = _measureCtx.measureText(sample);
            const h = (m.actualBoundingBoxAscent || mid * 0.8) + (m.actualBoundingBoxDescent || mid * 0.2);
            if (h <= targetH) lo = mid;
            else hi = mid - 1;
        }
        return Math.max(8, lo);
    }

    // Linear regression on the centres of the words in a line to estimate
    // its rotation. Tesseract's bbox is axis-aligned, but the centroid of
    // each word still tracks the slant of the original line of text.
    function estimateLineAngle(words) {
        const valid = (words || []).filter(w => w && w.bbox);
        if (valid.length < 2) return 0;
        const centres = valid.map(w => ({
            x: (w.bbox.x0 + w.bbox.x1) / 2,
            y: (w.bbox.y0 + w.bbox.y1) / 2
        }));
        let mx = 0, my = 0;
        for (const c of centres) { mx += c.x; my += c.y; }
        mx /= centres.length; my /= centres.length;
        let num = 0, den = 0;
        for (const c of centres) {
            num += (c.x - mx) * (c.y - my);
            den += (c.x - mx) * (c.x - mx);
        }
        if (den === 0) return 0;
        const deg = Math.atan(num / den) * 180 / Math.PI;
        // Ignore tiny noise-level angles; clamp to a sane range
        if (Math.abs(deg) < 0.5) return 0;
        if (deg > 30) return 30;
        if (deg < -30) return -30;
        return deg;
    }

    // ========== Editor Initialization ==========
    async function initEditor(img, lines) {
        const containerEl = document.getElementById('canvas-container');

        // Force a layout reflow so container has real dimensions
        containerEl.offsetHeight;

        let maxW = containerEl.clientWidth - 20;
        let maxH = containerEl.clientHeight - 20;

        // Fallback if container still has no size
        if (maxW <= 50) maxW = window.innerWidth - 360;
        if (maxH <= 50) maxH = window.innerHeight - 120;

        console.log('Container size:', maxW, 'x', maxH);
        console.log('Image natural size:', img.naturalWidth, 'x', img.naturalHeight);

        // Calculate scale to fit image in container
        const scale = Math.min(maxW / img.naturalWidth, maxH / img.naturalHeight, 1);
        const displayW = Math.round(img.naturalWidth * scale);
        const displayH = Math.round(img.naturalHeight * scale);

        console.log('Display size:', displayW, 'x', displayH, 'scale:', scale);

        // Set canvas size
        const canvasEl = document.getElementById('fabric-canvas');
        canvasEl.width = displayW;
        canvasEl.height = displayH;

        // Initialize Fabric.js
        fabricCanvas = new fabric.Canvas('fabric-canvas', {
            width: displayW,
            height: displayH,
            selection: true,
            preserveObjectStacking: true
        });

        // Set background image
        await new Promise((resolve) => {
            fabric.Image.fromURL(img.src, (fabricImg) => {
                fabricImg.scaleToWidth(displayW);
                fabricCanvas.setBackgroundImage(fabricImg, () => {
                    fabricCanvas.renderAll();
                    resolve();
                });
            }, { crossOrigin: 'anonymous' });
        });

        // Store scale for coordinate mapping
        const coordScale = scale;

        // Wait for web fonts to load before measuring/rendering text — without
        // this, the first paint uses a fallback font and the real font swaps
        // in later, which shifts glyph metrics and apparent color/anti-aliasing.
        if (document.fonts && document.fonts.ready) {
            try { await document.fonts.ready; } catch (_) { /* ignore */ }
        }

        // Create text overlays for each line
        textObjects = [];

        for (const line of lines) {
            if (!line.text || line.text.trim().length === 0) continue;

            const bbox = line.bbox;
            const textColor = sampleTextColor(bbox);
            const bgColor = sampleBackgroundColor(bbox);
            const fontType = detectFontType(bbox);

            const dispW = (bbox.x1 - bbox.x0) * coordScale;
            const dispH = (bbox.y1 - bbox.y0) * coordScale;
            const dispLeft = bbox.x0 * coordScale;
            const dispTop = bbox.y0 * coordScale;

            // Match rendered glyph height to the original bbox height so the
            // overlay text doesn't visibly shrink relative to the image text.
            const fontSize = fitFontSizeByHeight(fontType, dispH, line.text);

            // Recover line slant from word centres so that lines printed at
            // an angle (tilted photo / curled receipt) keep their slope when
            // rendered. bgRect and textbox share the exact same origin so
            // they rotate identically and stay aligned.
            const angle = estimateLineAngle(line.words);

            const bgRect = new fabric.Rect({
                left: dispLeft,
                top: dispTop,
                originX: 'left',
                originY: 'top',
                width: dispW,
                height: dispH,
                angle: angle,
                fill: bgColor,
                opacity: 0,
                selectable: false,
                evented: false,
                excludeFromExport: false
            });

            // Borders + controls are hidden because Fabric.Textbox
            // auto-recalculates its `height` from the line count whenever
            // text changes — so the textbox's own selection frame would
            // visibly shrink after edits. The visible frame is drawn on
            // bgRect (fixed at original bbox size) instead.
            const textbox = new fabric.Textbox(line.text, {
                left: dispLeft,
                top: dispTop,
                originX: 'left',
                originY: 'top',
                width: dispW,
                angle: angle,
                fontSize: Math.max(fontSize, 8),
                fontFamily: fontType,
                fill: 'transparent',
                editable: true,
                selectable: true,
                hasControls: false,
                hasBorders: false,
                padding: 1,
                splitByGrapheme: false,
                lockMovementX: true,
                lockMovementY: true,
                lockScalingX: true,
                lockScalingY: true,
                lockRotation: true,
                objectCaching: false,
                _ocrData: {
                    originalText: line.text,
                    bbox: bbox,
                    bgRect: bgRect,
                    textColor: textColor,
                    bgColor: bgColor,
                    angle: angle
                }
            });

            fabricCanvas.add(bgRect);
            fabricCanvas.add(textbox);
            textObjects.push(textbox);
        }

        fabricCanvas.renderAll();

        // Build text list
        buildTextList();

        // Set up canvas events
        setupCanvasEvents();
    }

    // ========== Canvas Events ==========
    function setupCanvasEvents() {
        fabricCanvas.on('selection:created', (e) => {
            if (e.selected && e.selected[0] && e.selected[0] instanceof fabric.Textbox) {
                activateTextObject(e.selected[0]);
            }
        });

        fabricCanvas.on('selection:updated', (e) => {
            // Deactivate previously selected
            if (selectedObject && selectedObject._ocrData) {
                deactivateTextObject(selectedObject);
            }
            if (e.selected && e.selected[0] && e.selected[0] instanceof fabric.Textbox) {
                activateTextObject(e.selected[0]);
            }
        });

        fabricCanvas.on('selection:cleared', () => {
            if (selectedObject && selectedObject._ocrData) {
                deactivateTextObject(selectedObject);
            }
            deselectTextObject();
        });

        // Also handle clicks on empty canvas area
        fabricCanvas.on('mouse:down', (e) => {
            if (!e.target) {
                fabricCanvas.discardActiveObject();
                fabricCanvas.renderAll();
            }
        });

        fabricCanvas.on('text:changed', (e) => {
            const obj = e.target;
            if (obj && obj._ocrData) {
                markEdited(obj);
                // bgRect is intentionally NOT resized — it stays locked to the
                // original text region so edits don't drift over neighbouring
                // pixels. New text simply renders inside that fixed region.
                fabricCanvas.renderAll();
                propText.value = obj.text;
                updateTextListItem(obj);
            }
        });

        setupZoomHandlers();
    }

    // ========== Zoom & Pan ==========
    function applyZoom(zoom, point) {
        if (!fabricCanvas) return;
        zoom = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, zoom));
        const target = point || { x: fabricCanvas.getWidth() / 2, y: fabricCanvas.getHeight() / 2 };
        fabricCanvas.zoomToPoint(target, zoom);
        fabricCanvas.requestRenderAll();
        updateZoomLabel();
    }

    function resetZoom() {
        if (!fabricCanvas) return;
        fabricCanvas.setViewportTransform([1, 0, 0, 1, 0, 0]);
        fabricCanvas.requestRenderAll();
        updateZoomLabel();
    }

    function updateZoomLabel() {
        if (!btnZoomLevel) return;
        const z = fabricCanvas ? fabricCanvas.getZoom() : 1;
        btnZoomLevel.textContent = `${Math.round(z * 100)}%`;
    }

    function setupZoomHandlers() {
        // Wheel = zoom around cursor (no modifier needed since the canvas
        // doesn't otherwise scroll).
        fabricCanvas.on('mouse:wheel', (opt) => {
            const delta = opt.e.deltaY;
            const zoom = fabricCanvas.getZoom() * (0.999 ** delta);
            applyZoom(zoom, { x: opt.e.offsetX, y: opt.e.offsetY });
            opt.e.preventDefault();
            opt.e.stopPropagation();
        });

        // Alt+drag = pan, so the user can move around when zoomed in
        // without disturbing text selection on a plain click.
        let isPanning = false;
        let lastX = 0, lastY = 0;

        fabricCanvas.on('mouse:down', (opt) => {
            if (opt.e.altKey) {
                isPanning = true;
                fabricCanvas.selection = false;
                fabricCanvas.discardActiveObject();
                lastX = opt.e.clientX;
                lastY = opt.e.clientY;
                fabricCanvas.defaultCursor = 'grabbing';
            }
        });

        fabricCanvas.on('mouse:move', (opt) => {
            if (!isPanning) return;
            const vpt = fabricCanvas.viewportTransform;
            vpt[4] += opt.e.clientX - lastX;
            vpt[5] += opt.e.clientY - lastY;
            lastX = opt.e.clientX;
            lastY = opt.e.clientY;
            fabricCanvas.requestRenderAll();
        });

        fabricCanvas.on('mouse:up', () => {
            if (isPanning) {
                isPanning = false;
                fabricCanvas.selection = true;
                fabricCanvas.defaultCursor = 'default';
            }
        });

        updateZoomLabel();
    }

    btnZoomIn.addEventListener('click', () => {
        if (!fabricCanvas) return;
        applyZoom(fabricCanvas.getZoom() * ZOOM_STEP);
    });

    btnZoomOut.addEventListener('click', () => {
        if (!fabricCanvas) return;
        applyZoom(fabricCanvas.getZoom() / ZOOM_STEP);
    });

    btnZoomLevel.addEventListener('click', resetZoom);

    // Keyboard shortcuts: Cmd/Ctrl + = / - / 0
    document.addEventListener('keydown', (e) => {
        if (!fabricCanvas) return;
        if (!(e.metaKey || e.ctrlKey)) return;
        if (e.key === '=' || e.key === '+') {
            e.preventDefault();
            applyZoom(fabricCanvas.getZoom() * ZOOM_STEP);
        } else if (e.key === '-') {
            e.preventDefault();
            applyZoom(fabricCanvas.getZoom() / ZOOM_STEP);
        } else if (e.key === '0') {
            e.preventDefault();
            resetZoom();
        }
    });

    // ========== Properties Panel ==========
    let selectedObject = null;
    let suppressPropUpdate = false;

    // Show bgRect (with selection stroke) + apply text color when selected.
    function activateTextObject(obj) {
        if (obj._ocrData) {
            obj._ocrData.bgRect.set({
                opacity: 1,
                stroke: '#6366f1',
                strokeWidth: 1,
                strokeUniform: true
            });
            obj.set('fill', obj._ocrData.textColor);
            fabricCanvas.renderAll();
        }
        selectTextObject(obj);
    }

    // On deselect: drop the selection stroke. If the user actually edited
    // this text box, leave bgRect+fill visible so the change persists on
    // the image. Otherwise revert to transparent so the original photo
    // shows through unchanged.
    function deactivateTextObject(obj) {
        if (!obj._ocrData) return;
        obj._ocrData.bgRect.set({ stroke: null, strokeWidth: 0 });
        if (!obj._ocrData.edited) {
            obj._ocrData.bgRect.set('opacity', 0);
            obj.set('fill', 'transparent');
        }
        fabricCanvas.renderAll();
    }

    function markEdited(obj) {
        if (!obj || !obj._ocrData) return;
        obj._ocrData.edited = true;
        obj._ocrData.bgRect.set('opacity', 1);
        if (obj.fill === 'transparent') {
            obj.set('fill', obj._ocrData.textColor);
        }
    }

    function selectTextObject(obj) {
        selectedObject = obj;
        textProperties.style.display = 'block';
        noSelection.style.display = 'none';

        suppressPropUpdate = true;

        propFont.value = obj.fontFamily || 'Inter';
        propSize.value = Math.round(obj.fontSize || 16);
        const colorHex = obj._ocrData?.textColor || obj.fill || '#000000';
        propColor.value = normalizeColor(colorHex);
        propColorHex.value = normalizeColor(colorHex);
        propText.value = obj.text || '';

        btnBold.classList.toggle('active', obj.fontWeight === 'bold');
        btnItalic.classList.toggle('active', obj.fontStyle === 'italic');
        btnUnderline.classList.toggle('active', obj.underline === true);

        suppressPropUpdate = false;

        // Highlight in text list
        highlightTextListItem(obj);
    }

    function deselectTextObject() {
        selectedObject = null;
        textProperties.style.display = 'none';
        noSelection.style.display = 'block';

        // Clear list highlights
        document.querySelectorAll('.text-list-item').forEach(el => el.classList.remove('active'));
    }

    function normalizeColor(color) {
        if (!color) return '#000000';
        if (color.startsWith('#') && color.length === 7) return color;
        if (color.startsWith('#') && color.length === 4) {
            return '#' + color[1] + color[1] + color[2] + color[2] + color[3] + color[3];
        }
        // Handle rgb() format
        const match = color.match(/rgb\((\d+),\s*(\d+),\s*(\d+)\)/);
        if (match) {
            const r = parseInt(match[1]).toString(16).padStart(2, '0');
            const g = parseInt(match[2]).toString(16).padStart(2, '0');
            const b = parseInt(match[3]).toString(16).padStart(2, '0');
            return `#${r}${g}${b}`;
        }
        return color;
    }

    // Property change handlers
    propFont.addEventListener('change', () => {
        if (!selectedObject || suppressPropUpdate) return;
        selectedObject.set('fontFamily', propFont.value);
        markEdited(selectedObject);
        fabricCanvas.renderAll();
    });

    propSize.addEventListener('input', () => {
        if (!selectedObject || suppressPropUpdate) return;
        const size = parseInt(propSize.value) || 16;
        selectedObject.set('fontSize', size);
        markEdited(selectedObject);
        fabricCanvas.renderAll();
    });

    btnSizeUp.addEventListener('click', () => {
        if (!selectedObject) return;
        const newSize = (parseInt(propSize.value) || 16) + 1;
        propSize.value = newSize;
        selectedObject.set('fontSize', newSize);
        markEdited(selectedObject);
        fabricCanvas.renderAll();
    });

    btnSizeDown.addEventListener('click', () => {
        if (!selectedObject) return;
        const newSize = Math.max(6, (parseInt(propSize.value) || 16) - 1);
        propSize.value = newSize;
        selectedObject.set('fontSize', newSize);
        markEdited(selectedObject);
        fabricCanvas.renderAll();
    });

    propColor.addEventListener('input', () => {
        if (!selectedObject || suppressPropUpdate) return;
        propColorHex.value = propColor.value;
        selectedObject.set('fill', propColor.value);
        if (selectedObject._ocrData) selectedObject._ocrData.textColor = propColor.value;
        markEdited(selectedObject);
        fabricCanvas.renderAll();
        updateTextListItem(selectedObject);
    });

    propColorHex.addEventListener('input', () => {
        if (!selectedObject || suppressPropUpdate) return;
        const hex = propColorHex.value;
        if (/^#[0-9a-fA-F]{6}$/.test(hex)) {
            propColor.value = hex;
            selectedObject.set('fill', hex);
            if (selectedObject._ocrData) selectedObject._ocrData.textColor = hex;
            markEdited(selectedObject);
            fabricCanvas.renderAll();
            updateTextListItem(selectedObject);
        }
    });

    propText.addEventListener('input', () => {
        if (!selectedObject || suppressPropUpdate) return;
        selectedObject.set('text', propText.value);
        markEdited(selectedObject);
        fabricCanvas.renderAll();
        updateTextListItem(selectedObject);
    });

    btnBold.addEventListener('click', () => {
        if (!selectedObject) return;
        const isBold = selectedObject.fontWeight === 'bold';
        selectedObject.set('fontWeight', isBold ? 'normal' : 'bold');
        btnBold.classList.toggle('active');
        markEdited(selectedObject);
        fabricCanvas.renderAll();
    });

    btnItalic.addEventListener('click', () => {
        if (!selectedObject) return;
        const isItalic = selectedObject.fontStyle === 'italic';
        selectedObject.set('fontStyle', isItalic ? 'normal' : 'italic');
        btnItalic.classList.toggle('active');
        markEdited(selectedObject);
        fabricCanvas.renderAll();
    });

    btnUnderline.addEventListener('click', () => {
        if (!selectedObject) return;
        selectedObject.set('underline', !selectedObject.underline);
        btnUnderline.classList.toggle('active');
        markEdited(selectedObject);
        fabricCanvas.renderAll();
    });

    // ========== Text List ==========
    function buildTextList() {
        textList.innerHTML = '';
        textCount.textContent = textObjects.length;

        textObjects.forEach((obj, idx) => {
            const item = document.createElement('div');
            item.className = 'text-list-item';
            item.dataset.index = idx;

            const swatch = document.createElement('div');
            swatch.className = 'text-color-swatch';
            swatch.style.backgroundColor = obj._ocrData?.textColor || obj.fill || '#000';

            const text = document.createElement('span');
            text.textContent = obj.text || '';

            const sizeBadge = document.createElement('span');
            sizeBadge.className = 'text-size-badge';
            sizeBadge.textContent = `${Math.round(obj.fontSize)}px`;

            item.appendChild(swatch);
            item.appendChild(text);
            item.appendChild(sizeBadge);

            item.addEventListener('click', () => {
                fabricCanvas.setActiveObject(obj);
                fabricCanvas.renderAll();
                selectTextObject(obj);
            });

            textList.appendChild(item);
        });
    }

    function highlightTextListItem(obj) {
        const idx = textObjects.indexOf(obj);
        document.querySelectorAll('.text-list-item').forEach((el, i) => {
            el.classList.toggle('active', i === idx);
        });

        // Scroll into view
        const activeItem = textList.querySelector('.text-list-item.active');
        if (activeItem) {
            activeItem.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        }
    }

    function updateTextListItem(obj) {
        const idx = textObjects.indexOf(obj);
        if (idx < 0) return;

        const item = textList.children[idx];
        if (!item) return;

        const swatch = item.querySelector('.text-color-swatch');
        const textSpan = item.querySelector('span:not(.text-size-badge)');
        const sizeBadge = item.querySelector('.text-size-badge');

        if (swatch) swatch.style.backgroundColor = obj._ocrData?.textColor || obj.fill || '#000';
        if (textSpan) textSpan.textContent = obj.text || '';
        if (sizeBadge) sizeBadge.textContent = `${Math.round(obj.fontSize)}px`;
    }

    // ========== Export ==========
    btnExport.addEventListener('click', () => {
        if (!fabricCanvas) return;

        // Deselect all objects before export
        fabricCanvas.discardActiveObject();
        fabricCanvas.renderAll();

        // Export at full canvas resolution
        const dataUrl = fabricCanvas.toDataURL({
            format: 'png',
            quality: 1,
            multiplier: 1
        });

        // Download
        const link = document.createElement('a');
        link.download = 'edited-image.png';
        link.href = dataUrl;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
    });

    // ========== Progress UI ==========
    function showProgress() {
        uploadSection.style.display = 'none';
        progressOverlay.style.display = 'flex';
    }

    function hideProgress() {
        progressOverlay.style.display = 'none';
    }

    function updateProgress(title, status, percent) {
        progressTitle.textContent = title;
        progressStatus.textContent = status;
        progressBar.style.width = `${percent}%`;
        progressPercent.textContent = `${percent}%`;
    }

    function showEditor() {
        editorSection.style.display = 'block';
        btnExport.style.display = 'inline-flex';
        btnReset.style.display = 'inline-flex';
    }

})();
