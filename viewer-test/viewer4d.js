/* viewer4d.js: interactive viewer for 4D Gaussian scenes (drag to move the camera, slider for time).
 *
 * The rendering approach (instanced quads that read the Gaussians from an integer data texture, a
 * counting sort by depth in a worker, front-to-back blending and a temporal opacity factor) follows
 * splaTV by Kevin Kwok, MIT License (see LICENSE-splaTV.txt), https://github.com/antimatter15/splaTV
 *
 * Scene record, 32 bytes = two RGBA32UI texels:
 *   texel 0: x, y, z float32 | quaternion (w, x, y, z) int8 x4
 *   texel 1: half scale_x, half scale_y | half scale_z, half t_center | half t_width, uint16 0 | r, g, b, a uint8
 * Opacity at frame t: a * exp(-((t - t_center) / t_width)^2) if t_width > 0, else a while |t - t_center| < 0.5.
 * The image is alpha * colour + (1 - alpha) * sky, the same compositing as the reconstruction method.
 */
(function () {
  'use strict';
  const TILE_W = 518, TILE_H = 294, SKY_COLS = 5, SKY_ROWS = 4, ROW = 1024;

  function sortWorker(self) {
    let pos = null, n = 0, last = null, want = null, busy = false;
    const ZN = 0.01, SCALE = 65535 / Math.log(1e6);
    function run(v) {
      const keys = new Uint16Array(n), counts = new Uint32Array(65536), starts = new Uint32Array(65536);
      for (let i = 0; i < n; i++) {
        const z = v[0] * pos[3 * i] + v[1] * pos[3 * i + 1] + v[2] * pos[3 * i + 2] + v[3];
        let k = z > ZN ? Math.log(z / ZN) * SCALE : 0;
        if (k > 65535) k = 65535;
        keys[i] = k;
        counts[keys[i]]++;
      }
      for (let i = 1; i < 65536; i++) starts[i] = starts[i - 1] + counts[i - 1];
      const order = new Uint32Array(n);
      for (let i = 0; i < n; i++) order[starts[keys[i]]++] = i;
      self.postMessage({ order: order }, [order.buffer]);
    }
    function tick() {
      if (busy || !pos || !want) return;
      const v = want;
      want = null;
      if (last && Math.hypot(v[0] - last[0], v[1] - last[1], v[2] - last[2]) < 0.002) return;
      busy = true;
      run(v);
      last = v;
      setTimeout(function () { busy = false; tick(); }, 0);
    }
    self.onmessage = function (e) {
      if (e.data.pos) { pos = e.data.pos; n = pos.length / 3; last = null; } else want = e.data.view;
      tick();
    };
  }

  const VS_SPLAT = `#version 300 es
precision highp float;
precision highp int;
uniform highp usampler2D u_tex;
uniform mat4 u_view;        // world -> camera, camera axes x right, y down, z forward
uniform vec4 u_K;           // fx, fy, cx, cy in canvas pixels
uniform vec2 u_viewport;    // canvas pixels
uniform float u_time;       // frame index
in vec2 a_corner;           // quad corner in standard deviations
in int a_index;
out vec4 vColor;
out vec2 vP;
void main() {
  gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
  ivec2 uv = ivec2((a_index & 0x3ff) << 1, a_index >> 10);
  uvec4 t1 = texelFetch(u_tex, uv + ivec2(1, 0), 0);
  vec2 szt = unpackHalf2x16(t1.y);
  float tw = unpackHalf2x16(t1.z).x;
  float dt = u_time - szt.y;
  float wgt = tw > 0.0 ? exp(-(dt / tw) * (dt / tw)) : (abs(dt) < 0.5 ? 1.0 : 0.0);
  if (wgt < 0.02) return;
  uvec4 t0 = texelFetch(u_tex, uv, 0);
  vec3 cam = (u_view * vec4(uintBitsToFloat(t0.xyz), 1.0)).xyz;
  if (cam.z < 0.01) return;
  vec2 ctr = vec2(u_K.x * cam.x / cam.z + u_K.z, u_K.y * cam.y / cam.z + u_K.w);
  if (any(greaterThan(abs(ctr - 0.5 * u_viewport), 0.5 * u_viewport + 600.0))) return;

  uint p = t0.w;
  ivec4 qi = ivec4(int(p & 0xffu), int((p >> 8) & 0xffu), int((p >> 16) & 0xffu), int(p >> 24));
  qi = (qi ^ 128) - 128;
  vec4 q = vec4(qi) / 127.0;
  q /= max(length(q), 1e-6);
  float w = q.x, x = q.y, y = q.z, z = q.w;
  mat3 R = mat3(1.0 - 2.0 * (y * y + z * z), 2.0 * (x * y + w * z), 2.0 * (x * z - w * y),
                2.0 * (x * y - w * z), 1.0 - 2.0 * (x * x + z * z), 2.0 * (y * z + w * x),
                2.0 * (x * z + w * y), 2.0 * (y * z - w * x), 1.0 - 2.0 * (x * x + y * y));
  vec3 s = vec3(unpackHalf2x16(t1.x), szt.x);
  mat3 M = mat3(u_view) * R * mat3(s.x, 0.0, 0.0, 0.0, s.y, 0.0, 0.0, 0.0, s.z);
  mat3 Sc = M * transpose(M);                       // covariance in camera space

  vec2 lim = 1.3 * 0.5 * u_viewport / u_K.xy;
  vec2 txy = cam.z * clamp(cam.xy / cam.z, -lim, lim);
  vec3 j0 = vec3(u_K.x / cam.z, 0.0, -u_K.x * txy.x / (cam.z * cam.z));
  vec3 j1 = vec3(0.0, u_K.y / cam.z, -u_K.y * txy.y / (cam.z * cam.z));
  float ca = dot(j0, Sc * j0) + 0.3, cb = dot(j0, Sc * j1), cc = dot(j1, Sc * j1) + 0.3;
  float mid = 0.5 * (ca + cc), rad = length(vec2(0.5 * (ca - cc), cb));
  float l1 = mid + rad, l2 = mid - rad;
  if (l2 <= 0.0) return;
  vec2 d = vec2(cb, l1 - ca);
  vec2 v1 = dot(d, d) < 1e-12 ? vec2(1.0, 0.0) : normalize(d);
  float r1 = min(sqrt(l1), 512.0), r2 = min(sqrt(l2), 512.0);
  if (any(greaterThan(abs(ctr - 0.5 * u_viewport), 0.5 * u_viewport + 3.0 * r1))) return;
  vec2 px = ctr + a_corner.x * r1 * v1 + a_corner.y * r2 * vec2(v1.y, -v1.x);
  gl_Position = vec4(2.0 * px.x / u_viewport.x - 1.0, 1.0 - 2.0 * px.y / u_viewport.y, 0.0, 1.0);
  vColor = vec4(float(t1.w & 0xffu), float((t1.w >> 8) & 0xffu), float((t1.w >> 16) & 0xffu), float(t1.w >> 24) * wgt) / 255.0;
  vP = a_corner;
}`;

  const FS_SPLAT = `#version 300 es
precision highp float;
in vec4 vColor;
in vec2 vP;
out vec4 frag;
void main() {
  float A = dot(vP, vP);
  if (A > 9.0) discard;
  float al = min(0.99, vColor.a * exp(-0.5 * A));
  if (al < 1.0 / 255.0) discard;
  frag = vec4(vColor.rgb * al, al);
}`;

  const VS_COMP = `#version 300 es
in vec2 a_corner;
void main() { gl_Position = vec4(a_corner / 3.0, 0.0, 1.0); }`;

  const FS_COMP = `#version 300 es
precision highp float;
uniform sampler2D u_fb, u_sky;
uniform mat3 u_rel;         // direction in the viewing camera -> direction in the recorded camera of this frame
uniform vec4 u_K, u_Ksky;   // fx, fy, cx, cy of the canvas / of one sky tile
uniform vec2 u_viewport, u_tile;
out vec4 frag;
void main() {
  vec2 px = vec2(gl_FragCoord.x, u_viewport.y - gl_FragCoord.y);
  vec3 d = u_rel * vec3((px - u_K.zw) / u_K.xy, 1.0);
  d.z = max(d.z, 1e-4);
  vec2 size = vec2(${TILE_W}.0, ${TILE_H}.0);
  vec2 uv = abs(u_Ksky.xy * d.xy / d.z + u_Ksky.zw);          // outside the recorded view the sky image is mirrored
  uv = clamp(size - abs(size - uv), vec2(0.5), size - 0.5);
  vec3 sky = texture(u_sky, (u_tile * size + uv) / vec2(${TILE_W * SKY_COLS}.0, ${TILE_H * SKY_ROWS}.0)).rgb;
  vec4 c = texelFetch(u_fb, ivec2(gl_FragCoord.xy), 0);
  float a = clamp(c.a, 0.0, 1.0);
  frag = vec4(clamp(a * c.rgb + (1.0 - a) * sky, 0.0, 1.0), 1.0);
}`;

  function program(gl, vs, fs) {
    const p = gl.createProgram();
    for (const [type, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error('shader: ' + gl.getShaderInfoLog(s));
      gl.attachShader(p, s);
    }
    gl.bindAttribLocation(p, 0, 'a_corner');
    gl.bindAttribLocation(p, 1, 'a_index');
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error('link: ' + gl.getProgramInfoLog(p));
    const u = {};
    for (let i = 0; i < gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS); i++) {
      const name = gl.getActiveUniform(p, i).name;
      u[name] = gl.getUniformLocation(p, name);
    }
    return { p: p, u: u };
  }

  // 3x3 / 4x4 matrices as row-major arrays
  const mul3 = (a, b) => [0, 1, 2].flatMap((i) => [0, 1, 2].map((j) => a[3 * i] * b[j] + a[3 * i + 1] * b[3 + j] + a[3 * i + 2] * b[6 + j]));
  const tr3 = (a) => [a[0], a[3], a[6], a[1], a[4], a[7], a[2], a[5], a[8]];
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const ease = (x) => x * x * (3 - 2 * x);
  const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };

  async function fetchBytes(url, total, onProgress) {
    const resp = await fetch(url);
    if (!resp.ok) throw new Error(resp.status + ' ' + url);
    const reader = resp.body.getReader(), parts = [];
    let got = 0;
    for (;;) {
      const r = await reader.read();
      if (r.done) break;
      parts.push(r.value);
      got += r.value.byteLength;
      onProgress(Math.min(1, got / total));
    }
    let blob = new Blob(parts);
    const head = new Uint8Array(await blob.slice(0, 2).arrayBuffer());
    if (head[0] === 0x1f && head[1] === 0x8b) blob = await new Response(blob.stream().pipeThrough(new DecompressionStream('gzip'))).blob();
    return blob.arrayBuffer();
  }

  function mount(root, opts) {
    const base = opts.base.replace(/\/?$/, '/');
    root.classList.add('v4d');
    const stage = el('div', 'v4d-stage');
    const canvas = el('canvas');
    const poster = el('img', 'v4d-poster');
    poster.alt = 'First frame of the reconstructed scene';
    const cover = el('div', 'v4d-cover');
    const loadBtn = el('button', 'v4d-load', 'Load interactive 4D scene');
    loadBtn.type = 'button';
    const note = el('div', 'v4d-note');
    cover.append(loadBtn, note);
    const prog = el('div', 'v4d-progress', '<i></i>');
    const badge = el('div', 'v4d-badge');
    const hint = el('div', 'v4d-hint', 'Drag to move the camera &nbsp;·&nbsp; Shift + drag to look around');
    stage.append(canvas, poster, cover, prog, badge, hint);
    const bar = el('div', 'v4d-bar');
    const seg = el('div', 'v4d-seg');
    const play = el('button', 'v4d-play', opts.autoplay !== false ? '❚❚' : '▶');
    play.type = 'button';
    play.setAttribute('aria-label', 'Play or pause');
    const slider = el('input', 'v4d-time');
    slider.type = 'range'; slider.min = 0; slider.step = 1; slider.value = 0;
    slider.setAttribute('aria-label', 'Frame');
    const flabel = el('span', 'v4d-frame');
    const views = el('div', 'v4d-views');
    bar.append(seg, play, slider, flabel, views);
    root.append(stage, bar);

    const st = { method: null, frame: 0, dx: 0, dy: 0, yaw: 0, pitch: 0, playing: opts.autoplay !== false, scenes: {}, dirty: false, tween: null, info: null, lastStep: 0, hold: !!opts.hold };
    let gl, pSplat, pComp, fbo, fbTex, fbFloat, cornerBuf, W = 0, H = 0;

    function fail(msg) { note.textContent = msg; loadBtn.style.display = 'none'; cover.style.display = ''; }

    function initGL() {
      gl = canvas.getContext('webgl2', { antialias: false, alpha: false, powerPreference: 'high-performance' });
      if (!gl) throw new Error('This viewer needs WebGL 2.');
      pSplat = program(gl, VS_SPLAT, FS_SPLAT);
      pComp = program(gl, VS_COMP, FS_COMP);
      fbFloat = !!gl.getExtension('EXT_color_buffer_float') || !!gl.getExtension('EXT_color_buffer_half_float');
      cornerBuf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, cornerBuf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-3, -3, 3, -3, 3, 3, -3, 3]), gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      fbTex = gl.createTexture();
      fbo = gl.createFramebuffer();
      gl.disable(gl.DEPTH_TEST);
    }

    function resize() {
      const cssW = stage.clientWidth || 800;
      const w = Math.round(Math.min(cssW * Math.min(window.devicePixelRatio || 1, 2), TILE_W * 3));
      const h = Math.round(w * TILE_H / TILE_W);
      if (w === W && h === H) return;
      W = w; H = h;
      canvas.width = W; canvas.height = H;
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, fbTex);
      if (fbFloat) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, W, H, 0, gl.RGBA, gl.HALF_FLOAT, null);
      else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, W, H, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, fbTex, 0);
      st.dirty = true;
    }

    // camera-to-world of the view: recorded pose of the frame, moved sideways / up and turned by the user
    function pose(m) {
      const c = st.info.methods[m].c2w[st.frame], lane = st.info.methods[m].lane;
      const R = [c[0], c[1], c[2], c[4], c[5], c[6], c[8], c[9], c[10]];
      const cy = Math.cos(st.yaw), sy = Math.sin(st.yaw), cp = Math.cos(st.pitch), sp = Math.sin(st.pitch);
      const Ru = mul3([cy, 0, sy, 0, 1, 0, -sy, 0, cy], [1, 0, 0, 0, cp, -sp, 0, sp, cp]);
      const tx = st.dx * lane, ty = -st.dy * lane;
      return { R: mul3(R, Ru), Rrec: R, t: [c[3] + R[0] * tx + R[1] * ty, c[7] + R[3] * tx + R[4] * ty, c[11] + R[6] * tx + R[7] * ty] };
    }

    function viewOf(ps) {
      const R = tr3(ps.R), t = ps.t;
      return [R[0], R[1], R[2], -(R[0] * t[0] + R[1] * t[1] + R[2] * t[2]),
              R[3], R[4], R[5], -(R[3] * t[0] + R[4] * t[1] + R[5] * t[2]),
              R[6], R[7], R[8], -(R[6] * t[0] + R[7] * t[1] + R[8] * t[2]), 0, 0, 0, 1];
    }

    function requestSort() {
      const sc = st.scenes[st.method];
      if (!sc || !sc.worker) return;
      const v = viewOf(pose(st.method));
      sc.worker.postMessage({ view: [v[8], v[9], v[10], v[11]] });
    }

    function changed() { st.dirty = true; requestSort(); }

    function draw() {
      const sc = st.scenes[st.method];
      if (!sc || !sc.count) return;
      const info = st.info.methods[st.method], k = info.K[st.frame], s = W / TILE_W;
      const K = [k[0] * s, k[1] * s, k[2] * s, k[3] * s];
      const ps = pose(st.method);
      gl.viewport(0, 0, W, H);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE_MINUS_DST_ALPHA, gl.ONE);
      gl.useProgram(pSplat.p);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, sc.tex);
      gl.uniform1i(pSplat.u.u_tex, 0);
      gl.uniformMatrix4fv(pSplat.u.u_view, true, viewOf(ps));
      gl.uniform4fv(pSplat.u.u_K, K);
      gl.uniform2f(pSplat.u.u_viewport, W, H);
      gl.uniform1f(pSplat.u.u_time, info.times[st.frame]);
      gl.bindBuffer(gl.ARRAY_BUFFER, sc.indexBuf);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribIPointer(1, 1, gl.INT, 0, 0);
      gl.vertexAttribDivisor(1, 1);
      gl.drawArraysInstanced(gl.TRIANGLE_FAN, 0, 4, sc.count);
      gl.disableVertexAttribArray(1);

      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.disable(gl.BLEND);
      gl.useProgram(pComp.p);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, fbTex);
      gl.uniform1i(pComp.u.u_fb, 1);
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, sc.sky);
      gl.uniform1i(pComp.u.u_sky, 2);
      gl.uniformMatrix3fv(pComp.u.u_rel, true, mul3(tr3(ps.Rrec), ps.R));
      gl.uniform4fv(pComp.u.u_K, K);
      gl.uniform4fv(pComp.u.u_Ksky, k);
      gl.uniform2f(pComp.u.u_viewport, W, H);
      gl.uniform2f(pComp.u.u_tile, st.frame % SKY_COLS, Math.floor(st.frame / SKY_COLS));
      gl.drawArrays(gl.TRIANGLE_FAN, 0, 4);
    }

    function setFrame(f) {
      st.frame = f;
      slider.value = f;
      flabel.textContent = 'frame ' + (f + 1) + ' / ' + st.info.frames;
      changed();
    }

    function loop(now) {
      if (st.tween) {
        const u = clamp((now - st.tween.t0) / st.tween.dur, 0, 1), e = ease(u);
        for (const key of ['dx', 'dy', 'yaw', 'pitch']) st[key] = st.tween.from[key] + (st.tween.to[key] - st.tween.from[key]) * e;
        if (u >= 1) st.tween = null;
        changed();
      }
      if (st.playing && st.scenes[st.method] && st.scenes[st.method].count && now - st.lastStep > 1000 / st.info.fps) {
        st.lastStep = now;
        setFrame((st.frame + 1) % st.info.frames);
      }
      if (st.dirty && gl && !st.hold) { resize(); st.dirty = false; draw(); }
      requestAnimationFrame(loop);
    }

    async function load(m) {
      const info = st.info.methods[m];
      if (st.scenes[m]) return st.scenes[m].ready;
      const sc = st.scenes[m] = { count: 0 };
      sc.ready = (async function () {
        prog.style.display = 'block';
        const buf = await fetchBytes(base + info.file, info.bytes, (p) => { prog.firstChild.style.width = (100 * p).toFixed(1) + '%'; });
        const src = new Uint8Array(buf), n = Math.floor(src.length / 32), rows = Math.ceil(n / ROW);
        const data = new Uint32Array(rows * ROW * 8), dst = new Uint8Array(data.buffer);
        if (info.layout === 'planes') {             // the file stores byte b of every record together
          for (let b = 0; b < 32; b++) for (let i = 0, off = b * n; i < n; i++) dst[32 * i + b] = src[off + i];
        } else dst.set(src.subarray(0, n * 32));
        const f32 = new Float32Array(data.buffer), posArr = new Float32Array(n * 3);
        for (let i = 0; i < n; i++) { posArr[3 * i] = f32[8 * i]; posArr[3 * i + 1] = f32[8 * i + 1]; posArr[3 * i + 2] = f32[8 * i + 2]; }
        sc.tex = gl.createTexture();
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, sc.tex);
        for (const key of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, key, gl.NEAREST);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32UI, ROW * 2, rows, 0, gl.RGBA_INTEGER, gl.UNSIGNED_INT, data);
        const img = new Image();
        img.src = base + info.sky;
        await img.decode();
        sc.sky = gl.createTexture();
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, sc.sky);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, img);
        for (const key of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, key, gl.LINEAR);
        for (const key of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, key, gl.CLAMP_TO_EDGE);
        sc.indexBuf = gl.createBuffer();
        sc.worker = new Worker(URL.createObjectURL(new Blob(['(', sortWorker.toString(), ')(self)'], { type: 'application/javascript' })));
        await new Promise(function (resolve) {
          sc.worker.onmessage = function (e) {
            gl.bindBuffer(gl.ARRAY_BUFFER, sc.indexBuf);
            gl.bufferData(gl.ARRAY_BUFFER, e.data.order, gl.DYNAMIC_DRAW);
            sc.count = n;
            st.dirty = true;
            resolve();
          };
          sc.worker.postMessage({ pos: posArr }, [posArr.buffer]);
          const v = viewOf(pose(m));
          sc.worker.postMessage({ view: [v[8], v[9], v[10], v[11]] });
        });
        prog.style.display = 'none';
      })();
      return sc.ready;
    }

    async function setMethod(m) {
      for (const b of seg.children) b.classList.toggle('on', b.dataset.m === m);
      try { await load(m); } catch (err) { delete st.scenes[m]; prog.style.display = 'none'; fail(String(err.message || err)); return; }
      st.method = m;
      badge.textContent = st.info.methods[m].label;
      badge.dataset.m = m;
      changed();
    }

    function goTo(v) {
      st.tween = { t0: performance.now(), dur: 700, from: { dx: st.dx, dy: st.dy, yaw: st.yaw, pitch: st.pitch }, to: { dx: v.dx || 0, dy: v.dy || 0, yaw: 0, pitch: 0 } };
    }

    function wire() {
      const lim = st.info.limits, rad = Math.PI / 180;
      let drag = null;
      canvas.addEventListener('pointerdown', function (e) {
        drag = { x: e.clientX, y: e.clientY, look: e.shiftKey || e.button === 2 };
        canvas.setPointerCapture(e.pointerId);
        st.tween = null;
        hint.classList.add('off');
      });
      canvas.addEventListener('pointermove', function (e) {
        if (!drag) return;
        const ux = (e.clientX - drag.x) / canvas.clientWidth, uy = (e.clientY - drag.y) / canvas.clientHeight;
        drag.x = e.clientX; drag.y = e.clientY;
        if (drag.look) {
          st.yaw = clamp(st.yaw - ux * 60 * rad, lim.yaw[0] * rad, lim.yaw[1] * rad);
          st.pitch = clamp(st.pitch + uy * 34 * rad, lim.pitch[0] * rad, lim.pitch[1] * rad);
        } else {
          st.dx = clamp(st.dx - ux * 2.5, lim.dx[0], lim.dx[1]);
          st.dy = clamp(st.dy + uy * 1.2, lim.dy[0], lim.dy[1]);
        }
        changed();
      });
      for (const type of ['pointerup', 'pointercancel']) canvas.addEventListener(type, function () { drag = null; });
      canvas.addEventListener('contextmenu', function (e) { e.preventDefault(); });
      slider.addEventListener('input', function () { st.playing = false; play.textContent = '▶'; setFrame(+slider.value); });
      play.addEventListener('click', function () { st.playing = !st.playing; play.textContent = st.playing ? '❚❚' : '▶'; });
      seg.addEventListener('click', function (e) { const b = e.target.closest('button'); if (b) setMethod(b.dataset.m); });
      views.addEventListener('click', function (e) { const b = e.target.closest('button'); if (b) goTo(st.info.views[+b.dataset.i]); });
      new ResizeObserver(function () { st.dirty = true; }).observe(stage);
    }

    fetch(base + 'scene.json').then(function (r) { return r.json(); }).then(function (info) {
      st.info = info;
      slider.max = info.frames - 1;
      flabel.textContent = 'frame 1 / ' + info.frames;
      for (const m of info.order) {
        const b = el('button', m === info.order[0] ? 'on' : '', info.methods[m].label);
        b.type = 'button'; b.dataset.m = m;
        seg.append(b);
      }
      info.views.forEach(function (v, i) { const b = el('button', '', v.label); b.type = 'button'; b.dataset.i = i; views.append(b); });
      poster.src = base + info.methods[info.order[0]].poster;
      const mb = (info.methods[info.order[0]].bytes / 1e6).toFixed(0);
      note.textContent = 'Downloads about ' + mb + ' MB per method. Needs a desktop browser with WebGL 2.';
      loadBtn.addEventListener('click', async function () {
        loadBtn.disabled = true;
        try { initGL(); } catch (err) { fail(String(err.message || err)); return; }
        wire();
        resize();
        cover.style.display = 'none';
        await setMethod(info.order[0]);
        if (st.method) { poster.style.display = 'none'; root.classList.add('live'); requestAnimationFrame(loop); }
      });
      if (opts.autoload) loadBtn.click();
    }).catch(function (err) { fail('Could not load the scene: ' + (err.message || err)); });

    return {
      state: st,
      snapshot: function () { resize(); draw(); return canvas.toDataURL('image/png'); },   // for automated checks
      set: function (o) { Object.assign(st, o); if (st.info) { if ('frame' in o) setFrame(o.frame); else changed(); } },
    };
  }

  window.AGT4D = { mount: mount };
})();
