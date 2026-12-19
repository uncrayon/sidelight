//! Reads the text on a page picture: PaddleOCR's PP-OCRv5 models, run by rten.
//!
//! 1. The detector marks where text is; each marked region becomes one line, as a rectangle
//!    that may lean a little, as lines on a crooked scan do.
//! 2. Each line is cut out, straightened and read by the recognizer, which gives characters
//!    and where along the line each one is, so every word gets its own box.
//! 3. The lines are put in reading order: columns left to right, top to bottom in each.

use std::sync::Arc;

use rten::{Model, RunOptions, ThreadPool};
use rten_imageproc::{BoundingRect, PointF, RetrievalMode, RotatedRect, Vec2, find_contours};
use rten_tensor::prelude::*;
use rten_tensor::{NdTensor, NdTensorView};

/// A picture in shades of grey, one byte a pixel, row after row.
pub struct Gray<'a> {
    pub width: usize,
    pub height: usize,
    pub data: &'a [u8],
}

impl Gray<'_> {
    fn at(&self, x: usize, y: usize) -> f32 {
        self.data[y * self.width + x] as f32
    }

    /// The shade at a point between pixels, white outside the picture.
    fn sample(&self, x: f32, y: f32) -> f32 {
        if x < -0.5 || y < -0.5 || x > self.width as f32 - 0.5 || y > self.height as f32 - 0.5 {
            return 255.0;
        }
        let x = x.clamp(0.0, (self.width - 1) as f32);
        let y = y.clamp(0.0, (self.height - 1) as f32);
        let (x0, y0) = (x.floor() as usize, y.floor() as usize);
        let (x1, y1) = ((x0 + 1).min(self.width - 1), (y0 + 1).min(self.height - 1));
        let (fx, fy) = (x - x0 as f32, y - y0 as f32);
        let top = self.at(x0, y0) * (1.0 - fx) + self.at(x1, y0) * fx;
        let bottom = self.at(x0, y1) * (1.0 - fx) + self.at(x1, y1) * fx;
        top * (1.0 - fy) + bottom * fy
    }
}

/// A box in fractions of the picture's width and height.
#[derive(Clone, Copy, Debug, serde::Serialize, serde::Deserialize, PartialEq)]
pub struct Frac {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub struct Word {
    pub text: String,
    #[serde(flatten)]
    pub frac: Frac,
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub struct Line {
    pub text: String,
    /// How sure the recognizer is, 0 to 1: the mean of its characters' probabilities.
    pub conf: f32,
    #[serde(flatten)]
    pub frac: Frac,
    pub words: Vec<Word>,
}

/// The detector sees the page at most this many pixels on its longer side. Text on a page at
/// that size is still 15 or more pixels tall, which it finds well, and it costs a third of
/// what a 200 dpi page would.
const DET_LONG_SIDE: f32 = 1600.0;
/// Where the detector's map counts as text, and how sure a region must be on average.
const DET_THRESHOLD: f32 = 0.3;
const BOX_THRESHOLD: f32 = 0.6;
/// The detector marks the middle of each line; its box is grown back by this much.
const UNCLIP_RATIO: f32 = 1.5;
/// The recognizer reads lines this many pixels tall, at least this wide.
const REC_HEIGHT: usize = 48;
const REC_MIN_WIDTH: usize = 320;
/// Longer lines are cut short: a whole page width at 48 pixels tall is about 2,000.
const REC_MAX_WIDTH: usize = 3200;
/// Lines read together. One at a time is fastest: lines in a batch are padded to the longest,
/// and reading the same page took 1.5 s one at a time, 1.9 s three at a time and 2.6 s six at a
/// time, with the same text. The cores are kept busy by reading lines in parallel instead.
const REC_BATCH: usize = 1;
/// Lines read with less confidence than this are noise: specks, rules, bits of figures.
const MIN_CONF: f32 = 0.5;

pub struct Engine {
    det: Model,
    rec: Model,
    /// The recognizer's characters; index 0 is CTC's blank, the last is a space.
    chars: Vec<String>,
    options: RunOptions,
    /// One-core pools, one per batch read at once.
    singles: Vec<Arc<ThreadPool>>,
}

pub type Error = Box<dyn std::error::Error + Send + Sync>;

impl Engine {
    /// `threads`: how many cores to use, so recognition can leave some for everything else.
    pub fn load(det: &[u8], rec: &[u8], dict: Vec<String>, threads: usize) -> Result<Engine, Error> {
        let det = Model::load(det.to_vec())?;
        let rec = Model::load(rec.to_vec())?;
        let mut chars = Vec::with_capacity(dict.len() + 2);
        chars.push(String::new());
        chars.extend(dict);
        chars.push(" ".into());
        let options = RunOptions::default().with_thread_pool(Some(Arc::new(ThreadPool::with_num_threads(threads.max(1)))));
        let singles = (0..threads.max(1)).map(|_| Arc::new(ThreadPool::with_num_threads(1))).collect();
        Ok(Engine { det, rec, chars, options, singles })
    }

    pub fn read(&self, img: &Gray) -> Result<Vec<Line>, Error> {
        if img.width < 8 || img.height < 8 || img.data.len() < img.width * img.height {
            return Ok(Vec::new());
        }
        let boxes = self.detect(img)?;
        let mut lines = self.recognize(img, &boxes)?;
        lines.retain(|l| l.conf >= MIN_CONF && !l.text.trim().is_empty());
        Ok(reading_order(lines))
    }

    /// Text lines, as rectangles in the picture's pixels, their up side up.
    fn detect(&self, img: &Gray) -> Result<Vec<RotatedRect>, Error> {
        let scale = (DET_LONG_SIDE / img.width.max(img.height) as f32).min(1.0);
        let round32 = |v: f32| (((v / 32.0).round() as usize) * 32).max(32);
        let (w, h) = (round32(img.width as f32 * scale), round32(img.height as f32 * scale));
        let (sx, sy) = (img.width as f32 / w as f32, img.height as f32 / h as f32);
        // ImageNet's mean and spread, per channel, the grey copied into all three.
        const MEAN: [f32; 3] = [0.485, 0.456, 0.406];
        const STD: [f32; 3] = [0.229, 0.224, 0.225];
        let mut data = vec![0.0f32; 3 * h * w];
        for y in 0..h {
            for x in 0..w {
                let v = img.sample((x as f32 + 0.5) * sx - 0.5, (y as f32 + 0.5) * sy - 0.5) / 255.0;
                for c in 0..3 {
                    data[(c * h + y) * w + x] = (v - MEAN[c]) / STD[c];
                }
            }
        }
        let input = NdTensor::from_data([1, 3, h, w], data);
        let (inp, out) = (self.det.input_ids()[0], self.det.output_ids()[0]);
        let result = self.det.run(vec![(inp, input.view().into())], &[out], Some(self.options.clone()))?;
        let probs: NdTensor<f32, 4> = result.into_iter().next().ok_or("no output")?.try_into()?;
        let probs = probs.slice([0, 0]);
        let mask = probs.map(|p| *p > DET_THRESHOLD);
        let mut boxes = Vec::new();
        for contour in find_contours(mask.view(), RetrievalMode::External).iter() {
            let points: Vec<PointF> = contour.iter().map(|p| p.to_f32()).collect();
            if points.len() < 4 {
                continue;
            }
            let Some(rect) = min_area_rect(&points) else { continue };
            if rect.width().min(rect.height()) < 3.0 || mean_inside(probs.view(), &rect) < BOX_THRESHOLD {
                continue;
            }
            // Grow it back by the area over the perimeter, as the detector was trained to expect.
            let (rw, rh) = (rect.width(), rect.height());
            let d = rw * rh * UNCLIP_RATIO / (2.0 * (rw + rh));
            let grown = rect.expanded(2.0 * d, 2.0 * d).orient_towards(Vec2::from_xy(0.0, -1.0));
            let c = grown.center();
            let up = grown.up_axis();
            // Back to the picture's pixels; the detector's x and y scales differ a little.
            let center = PointF::from_yx(c.y * sy, c.x * sx);
            let up = Vec2::from_xy(up.x * sx, up.y * sy).normalized();
            let right = Vec2::from_xy(-up.y, up.x);
            let width = grown.width() * (right.x.abs() * sx + right.y.abs() * sy);
            let height = grown.height() * (up.x.abs() * sx + up.y.abs() * sy);
            boxes.push(RotatedRect::new(center, up, width, height));
        }
        Ok(boxes)
    }

    fn recognize(&self, img: &Gray, boxes: &[RotatedRect]) -> Result<Vec<Line>, Error> {
        // Lines of like widths go together, so there is little padding to read.
        let mut order: Vec<usize> = (0..boxes.len()).collect();
        let ratio = |r: &RotatedRect| r.width() / r.height().max(1.0);
        order.sort_by(|&a, &b| ratio(&boxes[a]).total_cmp(&ratio(&boxes[b])));
        let batches: Vec<&[usize]> = order.chunks(REC_BATCH).collect();
        // The recognizer barely gets faster with more cores on one batch, so batches are read
        // side by side instead, one core each.
        let next = std::sync::atomic::AtomicUsize::new(0);
        let lines = std::sync::Mutex::new(vec![None; boxes.len()]);
        let failed = std::sync::Mutex::new(None);
        std::thread::scope(|scope| {
            for pool in self.singles.iter().take(batches.len()) {
                scope.spawn(|| {
                    let options = RunOptions::default().with_thread_pool(Some(pool.clone()));
                    loop {
                        let k = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                        let Some(batch) = batches.get(k) else { break };
                        match self.read_batch(img, boxes, batch, &options) {
                            Ok(read) => {
                                let mut lines = lines.lock().unwrap();
                                for (i, line) in batch.iter().zip(read) {
                                    lines[*i] = line;
                                }
                            }
                            Err(e) => {
                                *failed.lock().unwrap() = Some(e);
                                break;
                            }
                        }
                    }
                });
            }
        });
        if let Some(e) = failed.into_inner().unwrap() {
            return Err(e);
        }
        Ok(lines.into_inner().unwrap().into_iter().flatten().collect())
    }

    fn read_batch(&self, img: &Gray, boxes: &[RotatedRect], batch: &[usize], options: &RunOptions) -> Result<Vec<Option<Line>>, Error> {
        let ratio = |r: &RotatedRect| r.width() / r.height().max(1.0);
        let widths: Vec<usize> = batch
            .iter()
            .map(|&i| ((REC_HEIGHT as f32 * ratio(&boxes[i])).ceil() as usize).clamp(8, REC_MAX_WIDTH))
            .collect();
        let width = widths.iter().copied().max().unwrap_or(0).max(REC_MIN_WIDTH);
        // Padding is 0 after scaling to -1..1: mid grey, as the recognizer was trained.
        let plane = REC_HEIGHT * width;
        let mut data = vec![0.0f32; batch.len() * 3 * plane];
        for (k, &i) in batch.iter().enumerate() {
            let r = &boxes[i];
            let up = r.up_axis();
            let right = Vec2::from_xy(-up.y, up.x);
            let c = r.center();
            // The line's top-left corner, then steps along it and down it.
            let ox = c.x - right.x * r.width() / 2.0 + up.x * r.height() / 2.0;
            let oy = c.y - right.y * r.width() / 2.0 + up.y * r.height() / 2.0;
            let (su, sv) = (r.width() / widths[k] as f32, r.height() / REC_HEIGHT as f32);
            let base = k * 3 * plane;
            for v in 0..REC_HEIGHT {
                for u in 0..widths[k] {
                    let (fu, fv) = ((u as f32 + 0.5) * su, (v as f32 + 0.5) * sv);
                    let x = ox + right.x * fu - up.x * fv;
                    let y = oy + right.y * fu - up.y * fv;
                    data[base + v * width + u] = img.sample(x - 0.5, y - 0.5) / 127.5 - 1.0;
                }
            }
            data.copy_within(base..base + plane, base + plane);
            data.copy_within(base..base + plane, base + 2 * plane);
        }
        let input = NdTensor::from_data([batch.len(), 3, REC_HEIGHT, width], data);
        let (inp, out) = (self.rec.input_ids()[0], self.rec.output_ids()[0]);
        let result = self.rec.run(vec![(inp, input.view().into())], &[out], Some(options.clone()))?;
        let probs: NdTensor<f32, 3> = result.into_iter().next().ok_or("no output")?.try_into()?;
        // Each step covers this many of the line's pixels in the recognizer's input.
        let stride = width as f32 / probs.size(1) as f32;
        Ok(batch
            .iter()
            .enumerate()
            .map(|(k, &i)| self.decode(probs.slice([k]), &boxes[i], stride / widths[k] as f32, img))
            .collect())
    }

    /// CTC's best path: the likeliest character at each step, repeats and blanks dropped.
    /// `step`: how much of the line's width one step covers.
    fn decode(&self, probs: NdTensorView<f32, 2>, r: &RotatedRect, step: f32, img: &Gray) -> Option<Line> {
        let mut chars: Vec<(usize, f32)> = Vec::new(); // (character, middle along the line, 0..1)
        let mut sure = 0.0;
        let mut prev = 0;
        for t in 0..probs.size(0) {
            let row = probs.slice([t]);
            let (best, p) = row.iter().enumerate().fold((0, f32::MIN), |acc, (i, &p)| if p > acc.1 { (i, p) } else { acc });
            if best != 0 && best != prev && best < self.chars.len() {
                chars.push((best, (t as f32 + 0.5) * step));
                sure += p;
            }
            prev = best;
        }
        let text: String = chars.iter().map(|&(c, _)| self.chars[c].as_str()).collect();
        let text = text.trim().to_string();
        if text.is_empty() {
            return None;
        }
        let conf = sure / chars.len() as f32;
        // Words: runs of characters between spaces, each as wide as its characters' spread
        // plus half a character either side.
        let space = self.chars.len() - 1;
        let letters: Vec<f32> = chars.iter().filter(|c| c.0 != space).map(|c| c.1).collect();
        let pitch = if letters.len() > 1 { (letters[letters.len() - 1] - letters[0]) / (letters.len() - 1) as f32 } else { step };
        let mut words = Vec::new();
        let mut word = String::new();
        let (mut from, mut to) = (0.0f32, 0.0f32);
        for (k, &(c, at)) in chars.iter().enumerate() {
            if c != space {
                if word.is_empty() {
                    from = at;
                }
                word.push_str(&self.chars[c]);
                to = at;
            }
            if (c == space || k == chars.len() - 1) && !word.is_empty() {
                let a = (from - pitch / 2.0).max(0.0);
                let b = (to + pitch / 2.0).min(1.0);
                words.push(Word { text: std::mem::take(&mut word), frac: span(r, a, b, img) });
            }
        }
        Some(Line { text, conf, frac: span(r, 0.0, 1.0, img), words })
    }
}

/// The smallest rectangle around the points, at any angle: one of its sides lies along an edge
/// of their convex hull. (rten-imageproc's own gets long, slanted lines wrong.)
fn min_area_rect(points: &[PointF]) -> Option<RotatedRect> {
    let hull = convex_hull(points);
    if hull.len() < 3 {
        return None;
    }
    let mut best: Option<(f32, RotatedRect)> = None;
    for k in 0..hull.len() {
        let (a, b) = (hull[k], hull[(k + 1) % hull.len()]);
        let edge = Vec2::from_xy(b.x - a.x, b.y - a.y);
        if edge.length() < 1e-6 {
            continue;
        }
        let along = edge.normalized();
        let across = Vec2::from_xy(-along.y, along.x);
        let (mut lo_a, mut hi_a, mut lo_c, mut hi_c) = (f32::MAX, f32::MIN, f32::MAX, f32::MIN);
        for p in &hull {
            let d = Vec2::from_xy(p.x - a.x, p.y - a.y);
            let (u, v) = (along.dot(d), across.dot(d));
            (lo_a, hi_a, lo_c, hi_c) = (lo_a.min(u), hi_a.max(u), lo_c.min(v), hi_c.max(v));
        }
        let area = (hi_a - lo_a) * (hi_c - lo_c);
        if best.as_ref().is_some_and(|(b, _)| *b <= area) {
            continue;
        }
        let (mu, mv) = ((lo_a + hi_a) / 2.0, (lo_c + hi_c) / 2.0);
        let center = PointF::from_yx(a.y + along.y * mu + across.y * mv, a.x + along.x * mu + across.x * mv);
        best = Some((area, RotatedRect::new(center, across, hi_a - lo_a, hi_c - lo_c)));
    }
    best.map(|(_, r)| r)
}

/// The convex hull, by Andrew's monotone chain.
fn convex_hull(points: &[PointF]) -> Vec<PointF> {
    let mut p: Vec<PointF> = points.to_vec();
    p.sort_by(|a, b| a.x.total_cmp(&b.x).then(a.y.total_cmp(&b.y)));
    p.dedup_by(|a, b| a.x == b.x && a.y == b.y);
    if p.len() < 3 {
        return p;
    }
    let cross = |o: PointF, a: PointF, b: PointF| (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
    let mut hull: Vec<PointF> = Vec::with_capacity(p.len() * 2);
    for pass in 0..2 {
        let start = hull.len();
        let iter: Box<dyn Iterator<Item = &PointF>> = if pass == 0 { Box::new(p.iter()) } else { Box::new(p.iter().rev()) };
        for &q in iter {
            while hull.len() >= start + 2 && cross(hull[hull.len() - 2], hull[hull.len() - 1], q) <= 0.0 {
                hull.pop();
            }
            hull.push(q);
        }
        hull.pop();
    }
    hull
}

/// The mean of the detector's map inside a rectangle.
fn mean_inside(probs: NdTensorView<f32, 2>, r: &RotatedRect) -> f32 {
    let b = r.bounding_rect();
    let (h, w) = (probs.size(0) as i32, probs.size(1) as i32);
    let (x0, x1) = ((b.left().floor() as i32).max(0), (b.right().ceil() as i32).min(w - 1));
    let (y0, y1) = ((b.top().floor() as i32).max(0), (b.bottom().ceil() as i32).min(h - 1));
    let (mut sum, mut n) = (0.0, 0);
    for y in y0..=y1 {
        for x in x0..=x1 {
            if r.contains(PointF::from_yx(y as f32 + 0.5, x as f32 + 0.5)) {
                sum += probs[[y as usize, x as usize]];
                n += 1;
            }
        }
    }
    if n == 0 { 0.0 } else { sum / n as f32 }
}

/// The upright box around part of a line, from `a` to `b` along it (0..1), in fractions of
/// the picture.
fn span(r: &RotatedRect, a: f32, b: f32, img: &Gray) -> Frac {
    let up = r.up_axis();
    let right = Vec2::from_xy(-up.y, up.x);
    let c = r.center();
    let (w, h) = (r.width(), r.height());
    let mut xs = [0.0f32; 4];
    let mut ys = [0.0f32; 4];
    for (k, (along, across)) in [(a, 0.5), (b, 0.5), (a, -0.5), (b, -0.5)].into_iter().enumerate() {
        let d = (along - 0.5) * w;
        xs[k] = c.x + right.x * d + up.x * across * h;
        ys[k] = c.y + right.y * d + up.y * across * h;
    }
    let min = |v: &[f32; 4]| v.iter().copied().fold(f32::MAX, f32::min);
    let max = |v: &[f32; 4]| v.iter().copied().fold(f32::MIN, f32::max);
    let (iw, ih) = (img.width as f32, img.height as f32);
    let (x0, x1) = (min(&xs).max(0.0), max(&xs).min(iw));
    let (y0, y1) = (min(&ys).max(0.0), max(&ys).min(ih));
    Frac { x: x0 / iw, y: y0 / ih, w: (x1 - x0).max(0.0) / iw, h: (y1 - y0).max(0.0) / ih }
}

/// Lines in reading order, by cutting the page at its widest gaps: between columns where a
/// gap runs the whole height of a block, else between rows. A table's cells, being narrow, are
/// read row by row rather than as columns.
fn reading_order(mut lines: Vec<Line>) -> Vec<Line> {
    let mut idx: Vec<usize> = (0..lines.len()).collect();
    let mut out = Vec::with_capacity(lines.len());
    cut(&lines, &mut idx, &mut out);
    let mut taken: Vec<Option<Line>> = lines.drain(..).map(Some).collect();
    out.into_iter().filter_map(|i| taken[i].take()).collect()
}

fn gaps(spans: &mut [(f32, f32)]) -> Vec<(f32, f32)> {
    spans.sort_by(|a, b| a.0.total_cmp(&b.0));
    let mut out = Vec::new();
    let mut end = f32::MIN;
    for &(a, b) in spans.iter() {
        if end > f32::MIN && a > end {
            out.push((end, a));
        }
        end = end.max(b);
    }
    out
}

fn cut(lines: &[Line], idx: &mut [usize], out: &mut Vec<usize>) {
    if idx.len() <= 1 {
        out.extend_from_slice(idx);
        return;
    }
    let f = |i: usize| lines[i].frac;
    // A column: a vertical gap with text lines a fifth of the page wide on both sides.
    let mut xs: Vec<(f32, f32)> = idx.iter().map(|&i| (f(i).x, f(i).x + f(i).w)).collect();
    let column = gaps(&mut xs)
        .into_iter()
        .filter(|&(a, b)| {
            let mid = (a + b) / 2.0;
            let wide = |left: bool| idx.iter().filter(|&&i| (f(i).x + f(i).w / 2.0 < mid) == left && f(i).w > 0.2).count() >= 2;
            b - a > 0.01 && wide(true) && wide(false)
        })
        .max_by(|a, b| (a.1 - a.0).total_cmp(&(b.1 - b.0)));
    let mut ys: Vec<(f32, f32)> = idx.iter().map(|&i| (f(i).y, f(i).y + f(i).h)).collect();
    let row = gaps(&mut ys).into_iter().max_by(|a, b| (a.1 - a.0).total_cmp(&(b.1 - b.0)));
    let (pos, by_x) = match (column, row) {
        (Some(c), _) => ((c.0 + c.1) / 2.0, true),
        (None, Some(r)) => ((r.0 + r.1) / 2.0, false),
        (None, None) => {
            // Overlapping lines, such as words on one row of a table: left to right.
            idx.sort_by(|&a, &b| (f(a).y + f(a).h / 2.0).total_cmp(&(f(b).y + f(b).h / 2.0)));
            let mut rows: Vec<Vec<usize>> = Vec::new();
            for &i in idx.iter() {
                match rows.last_mut() {
                    Some(row) if (f(i).y + f(i).h / 2.0) < f(row[0]).y + f(row[0]).h => row.push(i),
                    _ => rows.push(vec![i]),
                }
            }
            for mut row in rows {
                row.sort_by(|&a, &b| f(a).x.total_cmp(&f(b).x));
                out.extend(row);
            }
            return;
        }
    };
    let first = |i: usize| if by_x { f(i).x + f(i).w / 2.0 < pos } else { f(i).y + f(i).h / 2.0 < pos };
    idx.sort_by_key(|&i| !first(i));
    let split = idx.iter().position(|&i| !first(i)).unwrap_or(idx.len());
    if split == 0 || split == idx.len() {
        idx.sort_by(|&a, &b| f(a).y.total_cmp(&f(b).y).then(f(a).x.total_cmp(&f(b).x)));
        out.extend_from_slice(idx);
        return;
    }
    let (a, b) = idx.split_at_mut(split);
    cut(lines, a, out);
    cut(lines, b, out);
}
