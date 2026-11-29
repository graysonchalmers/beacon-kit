import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import { defineWidget } from "../contract";
import { Frame } from "../_shared/Frame";

// Old Beacon "radar": rain loop over a map with Rain/Clouds/Map/Names layer chips, +/−/⌂ zoom tools,
// a caption ("No rain on the radar"), and a play button + time scrubber ending at "now".
// Layers are {z}/{x}/{y} tile templates. Like the old card (widgets.js rdrBuild) the widget stitches a canvas tile grid around
// `at`, recolours rain by dBZ (classic NEXRAD colours or a ramp), cuts IR cloud noise, and drops frames whose tiles all fail.
const Layer = z.enum(["rain", "clouds", "map", "labels"]);
const frame = z.object({ t: z.string().describe("ISO time"), rain: z.string().optional(), clouds: z.string().optional() });

const T = 256, W = 640, H = 480;
const world = (lat: number, lon: number, zz: number) => { const sz = T * 2 ** zz, s = Math.sin((lat * Math.PI) / 180);
  return [((lon + 180) / 360) * sz, (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * sz]; };
// NEXRAD N0Q colour -> dBZ (nearest stop); ramps map 0..1 (5..70 dBZ) to [at, r, g, b, alpha]
const DBZ = [[140,149,179,2],[67,94,159,8],[79,132,182,12],[106,208,228,17],[104,214,215,19],[53,214,91,22],[17,213,24,25],[10,128,14,33],
  [255,255,0,38],[231,192,0,42],[255,144,0,45],[255,0,0,50],[214,0,0,53],[192,0,0,55],[255,0,255,60],[153,85,201,65],[255,255,255,70]];
const RAMP: Record<string, number[][]> = {
  swamp: [[0, 70, 160, 132, .5], [.25, 104, 204, 128, .8], [.45, 170, 214, 96, .85], [.6, 232, 196, 84, .95], [.75, 236, 132, 72, 1], [1, 240, 96, 140, 1]],
  mono: [[0, 220, 228, 232, .25], [.4, 236, 240, 242, .7], [1, 255, 255, 255, 1]],
  ice: [[0, 60, 110, 170, .35], [.35, 80, 160, 230, .75], [.65, 150, 210, 255, .95], [1, 235, 245, 255, 1]] };
const dbzCache = new Map<number, number>();
const dbz = (r: number, g: number, b: number) => { const k = (r << 16) | (g << 8) | b; let d = dbzCache.get(k);
  if (d === undefined) { let best = 1e9; d = 0; for (const s of DBZ) { const e = (s[0] - r) ** 2 + (s[1] - g) ** 2 + (s[2] - b) ** 2; if (e < best) { best = e; d = s[3]; } } dbzCache.set(k, d); }
  return d; };
const ramp = (rp: number[][], t: number) => { let i = 1; while (i < rp.length - 1 && rp[i][0] < t) i++;
  const a = rp[i - 1], b = rp[i], f = Math.max(0, Math.min(1, (t - a[0]) / (b[0] - a[0] || 1))); return [1, 2, 3, 4].map((j) => a[j] + (b[j] - a[j]) * f); };
const load = (src: string) => new Promise<HTMLImageElement | null>((ok) => { const i = new Image(); i.crossOrigin = "anonymous"; i.onload = () => ok(i); i.onerror = () => ok(null); i.src = src; });
type View = { z: number; px: number; py: number };
async function layer(url: string, v: View, maxZ?: number) {
  const c = document.createElement("canvas"); c.width = W; c.height = H; const x = c.getContext("2d")!, n = 2 ** v.z;
  const over = maxZ !== undefined && v.z > maxZ, f = over ? 2 ** (v.z - maxZ!) : 1, sub = T / f; let got = 0; const jobs = [];
  for (let tx = Math.floor(v.px / T); tx * T < v.px + W; tx++) for (let ty = Math.floor(v.py / T); ty * T < v.py + H; ty++) {
    if (ty < 0 || ty >= n) continue; const rx = ((tx % n) + n) % n, dx = tx * T - v.px, dy = ty * T - v.py;
    const zz = over ? maxZ! : v.z, ux = over ? Math.floor(rx / f) : rx, uy = over ? Math.floor(ty / f) : ty;
    jobs.push(load(url.replace("{z}", String(zz)).replace("{x}", String(ux)).replace("{y}", String(uy))).then((i) => { if (!i) return; got++;
      if (over) x.drawImage(i, (rx % f) * sub, (ty % f) * sub, sub, sub, dx, dy, T, T); else x.drawImage(i, dx, dy); }));
  }
  await Promise.all(jobs); return got ? c : null;
}
function recolour(c: HTMLCanvasElement, fn: (r: number, g: number, b: number) => number[] | null) {
  const x = c.getContext("2d")!; let im: ImageData; try { im = x.getImageData(0, 0, c.width, c.height); } catch { return c; }   // tainted (no CORS): draw as is
  const d = im.data; for (let i = 0; i < d.length; i += 4) { if (!d[i + 3]) continue; const o = fn(d[i], d[i + 1], d[i + 2]);
    if (!o) d[i + 3] = 0; else { d[i] = o[0]; d[i + 1] = o[1]; d[i + 2] = o[2]; d[i + 3] = o[3]; } }
  x.putImageData(im, 0, 0); return c;
}
function soft(c: HTMLCanvasElement) { const s = document.createElement("canvas"); s.width = W / 2; s.height = H / 2; s.getContext("2d")!.drawImage(c, 0, 0, s.width, s.height);
  const o = document.createElement("canvas"); o.width = W; o.height = H; const ox = o.getContext("2d")!; ox.imageSmoothingQuality = "high"; ox.drawImage(s, 0, 0, W, H); return o; }
type Built = { base: HTMLCanvasElement | null; labels: HTMLCanvasElement | null; clouds: HTMLCanvasElement | null; frames: { t: string; c: HTMLCanvasElement | null; cl: HTMLCanvasElement | null }[] };

export const Radar = defineWidget({
  type: "radar", family: "2d", title: "Radar",
  options: z.object({ label: z.string().default("Radar"), icon: z.string().optional(),
    zoom: z.number().int().min(4).max(10).default(7), stepMs: z.number().default(450) }),
  data: z.object({ at: z.tuple([z.number(), z.number()]).optional(), light: z.boolean().optional(),
    base: z.string().optional(), labels: z.string().optional(), clouds: z.string().optional(), cloudsMaxZ: z.number().optional(),
    rainAlpha: z.number().optional(), cloudAlpha: z.number().optional(), ramp: z.string().optional(), min: z.number().optional(),
    frames: z.array(frame).default([]), note: z.string().optional(), error: z.string().optional() }),
  size: { min: [3, 3], default: [3, 4], max: [8, 6] },
  render: ({ options, data, state }) => {
    const home = options.zoom ?? 7;
    const [off, setOff] = useState<Record<z.infer<typeof Layer>, boolean>>({ rain: false, clouds: false, map: false, labels: false });
    const [z0, setZ] = useState(home);
    const [play, setPlay] = useState(true);
    const [i, setI] = useState(0);
    const [big, setBig] = useState(false);
    const [built, setBuilt] = useState<Built | null>(null);
    const cv = useRef<HTMLCanvasElement>(null);
    const key = JSON.stringify([data?.at, data?.base, data?.clouds, data?.frames?.map((f) => f.rain), data?.ramp, data?.rainAlpha, data?.cloudAlpha, data?.min, z0]);
    useEffect(() => {
      if (!data) return; let dead = false;
      const [lat, lon] = data.at ?? [41.88, -87.63], [px, py] = world(lat, lon, z0), v = { z: z0, px: Math.round(px - W / 2), py: Math.round(py - H / 2) };
      const rp = data.ramp ? RAMP[data.ramp] : undefined, ra = data.rainAlpha ?? 1, ca = data.cloudAlpha ?? 0.6, min = data.min ?? 5, light = !!data.light;
      const cloud = (r: number) => { const a = Math.max(0, Math.min(1, (r - 150) / 90)) * ca; return a < 0.02 ? null : light ? [96, 104, 112, a * 200] : [214, 222, 226, a * 190]; };
      const rain = (r: number, g: number, b: number) => { const d = dbz(r, g, b); if (d < min) return null; if (!rp) return [r, g, b, 255 * ra];
        const o = ramp(rp, (d - 5) / 65); return [o[0], o[1], o[2], o[3] * 255 * ra]; };
      (async () => {
        const [base, labels, clouds, frames] = await Promise.all([data.base ? layer(data.base, v) : null, data.labels ? layer(data.labels, v) : null,
          data.clouds ? layer(data.clouds, v, data.cloudsMaxZ).then((c) => c && soft(recolour(c, cloud))) : null,
          Promise.all((data.frames ?? []).map(async (f) => ({ t: f.t, c: f.rain ? await layer(f.rain, v).then((c) => c && soft(recolour(c, rain))) : null,
            cl: f.clouds ? await layer(f.clouds, v, data.cloudsMaxZ).then((c) => c && soft(recolour(c, cloud))) : null })))]);
        if (!dead) setBuilt({ base, labels, clouds, frames: frames.filter((f) => f.c || f.cl) });
      })();
      return () => { dead = true; };
    }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
    const fr = built?.frames ?? [], n = fr.length;
    useEffect(() => { setI(n ? n - 1 : 0); }, [n]);
    useEffect(() => {
      if (!play || n < 2) return;
      let k = i; const id = setInterval(() => { k = (k + 1) % (n + 3); setI(Math.min(k, n - 1)); }, options.stepMs ?? 450);
      return () => clearInterval(id);
    }, [play, n]); // eslint-disable-line react-hooks/exhaustive-deps
    const f = fr[Math.min(i, n - 1)];
    useEffect(() => {
      const c = cv.current, x = c?.getContext("2d"); if (!c || !x) return;
      x.fillStyle = data?.light ? "#e9e6df" : "#0e1316"; x.fillRect(0, 0, W, H);
      if (built?.base && !off.map) x.drawImage(built.base, 0, 0);
      const cl = f?.cl ?? built?.clouds; if (cl && !off.clouds) x.drawImage(cl, 0, 0);
      if (f?.c && !off.rain) { x.save(); x.shadowColor = "rgba(0,0,0,.85)"; x.shadowBlur = 5; x.shadowOffsetX = 1.5; x.shadowOffsetY = 2.5; x.drawImage(f.c, 0, 0); x.restore(); }
      if (built?.labels && !off.labels) { x.save(); x.globalAlpha = 0.7; x.drawImage(built.labels, 0, 0); x.restore(); }
    }, [built, f, off, data?.light]);
    const time = (s: string) => new Date(s).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    const caption = data?.error ?? (!built ? "Loading tiles…" : fr.some((x) => x.c) ? "" : data?.note ?? "No rain on the radar");
    const rb = "min-h-[30px] min-w-[30px] rounded-[7px] border border-bk-fg/20 bg-bk-bg/60 px-2 py-0.5 text-[0.8em] text-bk-fg hover:bg-bk-bg/80 hover:border-bk-warn focus-visible:border-bk-warn focus-visible:outline-none";
    return (
      <Frame title={options.label ?? "Radar"} icon={options.icon ?? "radar"} state={state === "ready" && !data ? "empty" : state} empty="Loading…"
        actions={<button type="button" aria-label="Larger" aria-pressed={big} onClick={() => setBig(!big)}
          className="grid size-7 place-items-center rounded-md border border-bk-line bg-bk-bg font-semibold text-bk-fg focus-visible:outline-2 focus-visible:outline-bk-accent">+</button>}>
        <div className="flex h-full flex-col">
          <div className="relative min-h-0 flex-1 overflow-hidden rounded-lg bg-bk-bg">
            <canvas ref={cv} width={W} height={H} aria-label="Radar map" className="absolute inset-0 h-full w-full object-cover" />
            <span aria-hidden className="absolute left-1/2 top-1/2 size-[10px] -translate-x-1/2 -translate-y-1/2 rounded-full border-[2.5px] border-bk-bg bg-bk-warn" />
            <div className="absolute left-1.5 top-1.5 flex max-w-[calc(100%-52px)] flex-wrap gap-1">
              {([["rain", "Rain"], ["clouds", "Clouds"], ["map", "Map"], ["labels", "Names"]] as const).map(([k, l]) =>
                <button key={k} type="button" aria-pressed={!off[k]} title={`Show or hide the ${l.toLowerCase()} layer`}
                  onClick={() => setOff({ ...off, [k]: !off[k] })} className={`${rb} ${off[k] ? "line-through opacity-45" : ""}`}>{l}</button>)}
            </div>
            <div className="absolute right-1.5 top-1.5 flex flex-col gap-1">
              <button type="button" className={rb} aria-label="Zoom in" title="Zoom in" onClick={() => setZ(Math.min(10, z0 + 1))}>+</button>
              <button type="button" className={rb} aria-label="Zoom out" title="Zoom out" onClick={() => setZ(Math.max(4, z0 - 1))}>−</button>
              <button type="button" className={rb} aria-label="Reset view" title="Back to the home view" onClick={() => setZ(home)}>⌂</button>
            </div>
            {caption && <span role="status" className="absolute bottom-2 left-2 rounded-md bg-bk-bg/60 px-[7px] py-0.5 text-[0.8em] tabular-nums text-bk-fg">{caption}</span>}
          </div>
          <div className="relative mt-1.5 flex items-center gap-2 pt-4">
            {f && <span className="pointer-events-none absolute top-0 -translate-x-1/2 whitespace-nowrap rounded-[5px] bg-bk-bg/60 px-1.5 py-px text-[0.72em] tabular-nums"
              style={{ left: `calc(46px + (100% - 100px) * ${n > 1 ? i / (n - 1) : 1})` }}>{time(f.t)}{i === n - 1 ? " · now" : ""}</span>}
            <button type="button" className={rb} aria-label="Play or pause" aria-pressed={play} title="Play or pause the loop" onClick={() => setPlay(!play)}>{play ? "⏸" : "▶"}</button>
            <span className="whitespace-nowrap text-[0.72em] tabular-nums opacity-70">{n ? time(fr[0].t) : ""}</span>
            <input type="range" min={0} max={Math.max(0, n - 1)} value={Math.min(i, Math.max(0, n - 1))} aria-label="Radar time"
              title="Drag to scrub through time: oldest on the left, now on the right"
              onChange={(e) => { setPlay(false); setI(+e.target.value); }} className="h-6 min-w-0 flex-1 accent-bk-warn" />
            <span className="whitespace-nowrap text-[0.72em] tabular-nums opacity-70">now</span>
          </div>
        </div>
      </Frame>
    );
  },
});
