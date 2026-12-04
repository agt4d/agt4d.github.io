/* viewer4d.js: interactive viewer for 4D Gaussian scenes, drawn as points like the project videos.
 * Left-drag rotates, right-drag (or Shift + drag) pans, the wheel zooms, the slider moves through time.
 *
 * Every Gaussian whose opacity at the current time exceeds a threshold is drawn as an opaque disc about two
 * source pixels wide (footprint = world size of one source pixel at its depth). Short uncovered runs between
 * covered pixels are then filled (vertical pass, then horizontal), so surfaces seen at a grazing angle read
 * as surfaces. Both steps repeat what the videos' point renderer does.
 *
 * The data layout (records in an integer data texture read by instanced quads, temporal opacity) follows
 * splaTV by Kevin Kwok, MIT License (see LICENSE-splaTV.txt), https://github.com/antimatter15/splaTV
 *
 * Scene record, 32 bytes = two RGBA32UI texels:
 *   texel 0: x, y, z float32 | unused
 *   texel 1: unused | unused, half t_center | half t_width, half footprint | r, g, b, a uint8
 * Opacity at time t: a * exp(-((t - t_center) / t_width)^2) if t_width > 0, else a while |t - t_center| < 0.5.
 */
(function () {
  'use strict';
  const ROW = 1024, RAD = Math.PI / 180;
  const BG = [11 / 255, 12 / 255, 16 / 255];

  const HEAD = `#version 300 es
precision highp float;
precision highp int;
uniform highp usampler2D u_tex;
uniform mat4 u_view;        // world -> camera, camera axes x right, y down, z forward
uniform vec4 u_K;           // fx, fy, cx, cy in canvas pixels
uniform vec2 u_viewport;    // canvas pixels
uniform float u_time, u_near;
in vec2 a_corner;           // quad corner, +-3
`;

  const VS_POINT = HEAD + `
uniform float u_thr;
uniform vec3 u_size;        // disc diameter = clamp(footprint in pixels * x, y, z)
out vec3 vColor;
out vec2 vP;
void main() {
  gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
  ivec2 uv = ivec2((gl_InstanceID & 0x3ff) << 1, gl_InstanceID >> 10);
  uvec4 t1 = texelFetch(u_tex, uv + ivec2(1, 0), 0);
  vec2 tf = unpackHalf2x16(t1.z);
  float dt = u_time - unpackHalf2x16(t1.y).y;
  float wgt = tf.x > 0.0 ? exp(-(dt / tf.x) * (dt / tf.x)) : (abs(dt) < 0.5 ? 1.0 : 0.0);
  if (float(t1.w >> 24) / 255.0 * wgt < u_thr) return;
  uvec4 t0 = texelFetch(u_tex, uv, 0);
  vec3 cam = (u_view * vec4(uintBitsToFloat(t0.xyz), 1.0)).xyz;
  if (cam.z < u_near) return;
  vec2 ctr = vec2(u_K.x * cam.x / cam.z + u_K.z, u_K.y * cam.y / cam.z + u_K.w);
  float r = 0.5 * clamp(tf.y * u_K.x / cam.z * u_size.x, u_size.y, u_size.z);
  if (any(greaterThan(abs(ctr - 0.5 * u_viewport), 0.5 * u_viewport + r))) return;
  vec2 px = ctr + a_corner / 3.0 * r;
  gl_Position = vec4(2.0 * px.x / u_viewport.x - 1.0, 1.0 - 2.0 * px.y / u_viewport.y, 1.0 - 2.0 * u_near / cam.z, 1.0);
  vColor = vec3(float(t1.w & 0xffu), float((t1.w >> 8) & 0xffu), float((t1.w >> 16) & 0xffu)) / 255.0;
  vP = a_corner / 3.0;
}`;

  const FS_POINT = `#version 300 es
precision highp float;
in vec3 vColor;
in vec2 vP;
out vec4 frag;
void main() {
  if (dot(vP, vP) > 1.0) discard;
  frag = vec4(vColor, 1.0);          // alpha 1 marks the pixel as covered
}`;

  const VS_QUAD = `#version 300 es
in vec2 a_corner;
void main() { gl_Position = vec4(a_corner / 3.0, 0.0, 1.0); }`;

  // fills an uncovered pixel when covered pixels lie on both sides along u_dir and the uncovered run is short
  const FS_FILL = `#version 300 es
precision highp float;
uniform sampler2D u_src;
uniform ivec2 u_dir, u_max;
uniform int u_gap;
uniform vec3 u_bg;
uniform bool u_last;
out vec4 frag;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec4 c = texelFetch(u_src, p, 0);
  if (c.a < 0.5) {
    int da = 0, db = 0;
    vec4 ca = vec4(0.0), cb = vec4(0.0);
    for (int i = 1; i <= 64; i++) {
      if (i > u_gap) break;
      if (da == 0) { vec4 s = texelFetch(u_src, clamp(p - i * u_dir, ivec2(0), u_max), 0); if (s.a >= 0.5) { da = i; ca = s; } }
      if (db == 0) { vec4 s = texelFetch(u_src, clamp(p + i * u_dir, ivec2(0), u_max), 0); if (s.a >= 0.5) { db = i; cb = s; } }
      if (da > 0 && db > 0) break;
    }
    if (da > 0 && db > 0 && da + db <= u_gap + 1) c = da <= db ? ca : cb;
  }
  frag = u_last ? vec4(c.a >= 0.5 ? c.rgb : u_bg, 1.0) : c;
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
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error('link: ' + gl.getProgramInfoLog(p));
    const u = {};
    for (let i = 0; i < gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS); i++) {
      const name = gl.getActiveUniform(p, i).name;
      u[name] = gl.getUniformLocation(p, name);
    }
    return { p: p, u: u };
  }

  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const add = (a, b, s) => [a[0] + s * b[0], a[1] + s * b[1], a[2] + s * b[2]];
  const norm = (a) => { const n = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / n, a[1] / n, a[2] / n]; };
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const ease = (x) => x * x * (3 - 2 * x);
  const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };

  // ego frame of one method's world: camera centres, path length u, forward / right / up
  function egoFrame(c2w) {
    const C = c2w.map((c) => [c[3], c[7], c[11]]);
    let u = 0;
    for (let i = 1; i < C.length; i++) u += Math.hypot(C[i][0] - C[i - 1][0], C[i][1] - C[i - 1][1], C[i][2] - C[i - 1][2]);
    const f = norm(add(C[C.length - 1], C[0], -1));
    let up = [-c2w[0][1], -c2w[0][5], -c2w[0][9]];
    up = norm(add(up, f, -dot(up, f)));
    return { C: C, u: u, f: f, up: up, right: cross(f, up) };
  }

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
    const rig = el('canvas', 'v4d-rig');
    const poster = el('img', 'v4d-poster');
    poster.alt = 'Reconstructed scene';
    const cover = el('div', 'v4d-cover');
    const loadBtn = el('button', 'v4d-load', 'Load interactive 4D scene');
    loadBtn.type = 'button';
    const note = el('div', 'v4d-note');
    cover.append(loadBtn, note);
    const prog = el('div', 'v4d-progress', '<i></i>');
    const badge = el('div', 'v4d-badge');
    const hint = el('div', 'v4d-hint', 'Left-drag: rotate &nbsp;·&nbsp; Right-drag: pan &nbsp;·&nbsp; Scroll: zoom');
    stage.append(canvas, rig, poster, cover, prog, badge, hint);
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
    const thumbs = el('div', 'v4d-thumbs');
    root.append(stage, bar, thumbs);

    const st = { method: null, frame: 0, cam: null, playing: opts.autoplay !== false, sway: opts.sway !== false, scenes: {}, dirty: false,
                 tween: null, info: null, ego: {}, lastStep: 0, hold: !!opts.hold, live: false, key: null, list: [] };
    let gl, pPoint, pFill, fboA, fboB, texA, texB, depthA, W = 0, H = 0, t0 = 0;

    function fail(msg) { note.textContent = msg; loadBtn.style.display = 'none'; cover.style.display = ''; }

    function initGL() {
      gl = canvas.getContext('webgl2', { antialias: false, alpha: false, depth: false, powerPreference: 'high-performance' });
      if (!gl) throw new Error('This viewer needs WebGL 2.');
      pPoint = program(gl, VS_POINT, FS_POINT);
      pFill = program(gl, VS_QUAD, FS_FILL);
      texA = gl.createTexture(); texB = gl.createTexture();
      fboA = gl.createFramebuffer(); fboB = gl.createFramebuffer();
      depthA = gl.createRenderbuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-3, -3, 3, -3, 3, 3, -3, 3]), gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    }

    function resize() {
      const cssW = stage.clientWidth || 800, cssH = stage.clientHeight || 450;
      const w = Math.round(Math.min(cssW * Math.min(window.devicePixelRatio || 1, 2), 1920)), h = Math.round(w * cssH / cssW);
      if (w === W && h === H) return;
      W = w; H = h;
      canvas.width = W; canvas.height = H;
      rig.width = W; rig.height = H;
      for (const [unit, tex, fbo] of [[gl.TEXTURE1, texA, fboA], [gl.TEXTURE2, texB, fboB]]) {
        gl.activeTexture(unit);
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, W, H, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        for (const k of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, k, gl.NEAREST);
        gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      }
      gl.bindRenderbuffer(gl.RENDERBUFFER, depthA);
      gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, W, H);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fboA);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depthA);
      st.dirty = true;
    }

    // Orbit camera in the method's ego frame, lengths in units of the driven path u (same construction as the
    // videos): pivot = camera centre at frame kb + off (forward, right, up); eye = pivot + dist * direction.
    function pose(m) {
      const E = st.ego[m], c = st.cam, kb = st.info.view.kb;
      let piv = E.C[kb];
      piv = add(add(add(piv, E.f, c.off[0] * E.u), E.right, c.off[1] * E.u), E.up, c.off[2] * E.u);
      const yaw = c.yaw * RAD, e = c.el * RAD;
      const d = add(add(add([0, 0, 0], E.f, -Math.cos(e) * Math.cos(yaw)), E.right, Math.cos(e) * Math.sin(yaw)), E.up, Math.sin(e));
      const eye = add(piv, d, c.dist * E.u);
      const z = norm(add(piv, eye, -1));
      const dn = [-E.up[0], -E.up[1], -E.up[2]];
      const y = norm(add(dn, z, -dot(dn, z)));
      const x = cross(y, z);
      return { x: x, y: y, z: z, eye: eye, u: E.u };
    }

    function viewOf(ps) {
      return [ps.x[0], ps.x[1], ps.x[2], -dot(ps.x, ps.eye), ps.y[0], ps.y[1], ps.y[2], -dot(ps.y, ps.eye),
              ps.z[0], ps.z[1], ps.z[2], -dot(ps.z, ps.eye), 0, 0, 0, 1];
    }

    function intrinsics() {
      const fx = (W / 2) / Math.tan(st.info.view.hfov * RAD / 2);
      return [fx, fx, W / 2, H * st.info.view.cy];
    }

    function changed() { st.dirty = true; }

    // ego camera path up to the current frame and the camera frustum at the current frame, drawn on a 2D overlay
    function drawRig(ps, K) {
      const ctx = rig.getContext('2d'), info = st.info.methods[st.method], E = st.ego[st.method], near = 0.02 * ps.u;
      ctx.clearRect(0, 0, W, H);
      if (!st.info.view.rig) return;
      const cam = (p) => { const q = add(p, ps.eye, -1); return [dot(ps.x, q), dot(ps.y, q), dot(ps.z, q)]; };
      const line = (a, b) => {
        let p = cam(a), q = cam(b);
        if (p[2] < near && q[2] < near) return;
        if (p[2] < near) p = add(p, add(q, p, -1), (near - p[2]) / (q[2] - p[2]));
        if (q[2] < near) q = add(q, add(p, q, -1), (near - q[2]) / (p[2] - q[2]));
        ctx.moveTo(K[0] * p[0] / p[2] + K[2], K[1] * p[1] / p[2] + K[3]);
        ctx.lineTo(K[0] * q[0] / q[2] + K[2], K[1] * q[1] / q[2] + K[3]);
      };
      ctx.lineWidth = Math.max(1.5, W / 640);
      ctx.lineCap = 'round';
      ctx.strokeStyle = '#f5f7fa';
      ctx.beginPath();
      for (let i = 1; i <= st.frame; i++) line(E.C[i - 1], E.C[i]);
      ctx.stroke();
      const c = info.c2w[st.frame], k = info.K[st.frame], o = E.C[st.frame], dep = 0.10 * ps.u, cs = [];
      for (const [px, py] of [[0, 0], [st.info.width, 0], [st.info.width, st.info.height], [0, st.info.height]]) {
        const r = [(px - k[2]) / k[0] * dep, (py - k[3]) / k[1] * dep, dep];
        cs.push([o[0] + c[0] * r[0] + c[1] * r[1] + c[2] * r[2], o[1] + c[4] * r[0] + c[5] * r[1] + c[6] * r[2], o[2] + c[8] * r[0] + c[9] * r[1] + c[10] * r[2]]);
      }
      const e = add(o, ps.eye, -1);
      if (Math.hypot(e[0], e[1], e[2]) < 0.12 * ps.u) return;      // the viewer sits in the ego camera: no frustum
      ctx.strokeStyle = '#22c3ee';
      ctx.beginPath();
      for (let j = 0; j < 4; j++) { line(o, cs[j]); line(cs[j], cs[(j + 1) % 4]); }
      ctx.stroke();
    }

    function draw() {
      const sc = st.scenes[st.method];
      if (!sc || !sc.count) return;
      const info = st.info.methods[st.method], ps = pose(st.method), K = intrinsics(), s = W / 960, pt = st.info.view.point;
      gl.viewport(0, 0, W, H);
      gl.disable(gl.BLEND);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fboA);
      gl.enable(gl.DEPTH_TEST);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.useProgram(pPoint.p);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, sc.tex);
      gl.uniform1i(pPoint.u.u_tex, 0);
      gl.uniformMatrix4fv(pPoint.u.u_view, true, viewOf(ps));
      gl.uniform4fv(pPoint.u.u_K, K);
      gl.uniform2f(pPoint.u.u_viewport, W, H);
      gl.uniform1f(pPoint.u.u_time, info.times[st.frame]);
      gl.uniform1f(pPoint.u.u_near, 0.02 * ps.u);
      gl.uniform1f(pPoint.u.u_thr, pt.thr);
      gl.uniform3f(pPoint.u.u_size, pt.size, pt.min * s, pt.max * s);
      gl.drawArraysInstanced(gl.TRIANGLE_FAN, 0, 4, sc.count);
      gl.disable(gl.DEPTH_TEST);
      gl.useProgram(pFill.p);
      gl.uniform1i(pFill.u.u_gap, Math.min(64, Math.round(pt.gap * s)));
      gl.uniform2i(pFill.u.u_max, W - 1, H - 1);
      gl.uniform3fv(pFill.u.u_bg, BG);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fboB);        // vertical pass
      gl.uniform1i(pFill.u.u_src, 1);
      gl.uniform2i(pFill.u.u_dir, 0, 1);
      gl.uniform1i(pFill.u.u_last, 0);
      gl.drawArrays(gl.TRIANGLE_FAN, 0, 4);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);        // horizontal pass, onto the canvas
      gl.uniform1i(pFill.u.u_src, 2);
      gl.uniform2i(pFill.u.u_dir, 1, 0);
      gl.uniform1i(pFill.u.u_last, 1);
      gl.drawArrays(gl.TRIANGLE_FAN, 0, 4);
      drawRig(ps, K);
    }

    function setFrame(f) {
      st.frame = f;
      slider.value = f;
      flabel.textContent = 'frame ' + (f + 1) + ' / ' + st.info.frames;
      changed();
    }

    function loop(now) {
      if (st.tween) {
        const u = clamp((now - st.tween.t0) / st.tween.dur, 0, 1), e = ease(u), a = st.tween.from, b = st.tween.to;
        st.cam = { yaw: a.yaw + (b.yaw - a.yaw) * e, el: a.el + (b.el - a.el) * e, dist: a.dist + (b.dist - a.dist) * e,
                   off: [0, 1, 2].map((i) => a.off[i] + (b.off[i] - a.off[i]) * e) };
        if (u >= 1) st.tween = null;
        changed();
      } else if (st.sway && st.method && !st.hold) {      // slow sway until the first interaction
        st.cam.yaw = st.info.view.home.yaw + 7 * Math.sin((now - t0) / 1000 * 0.55);
        changed();
      }
      const sc = st.scenes[st.method];
      if (st.playing && sc && sc.count && now - st.lastStep > 1000 / st.info.fps) {
        st.lastStep = now;
        setFrame(st.frame + 1 >= st.info.frames ? st.info.first : st.frame + 1);
      }
      if (st.dirty && gl && !st.hold) { resize(); st.dirty = false; draw(); }
      requestAnimationFrame(loop);
    }

    function load(m) {
      const info = st.info.methods[m], key = st.key;
      if (st.scenes[m]) return st.scenes[m].ready;
      const sc = st.scenes[m] = { count: 0 };
      sc.ready = (async function () {
        prog.style.display = 'block';
        prog.firstChild.style.width = '0';
        const buf = await fetchBytes(base + key + '/' + info.file, info.bytes, (p) => { prog.firstChild.style.width = (100 * p).toFixed(1) + '%'; });
        if (st.key !== key) return;                  // another scene was chosen meanwhile
        const src = new Uint8Array(buf), n = Math.floor(src.length / 32), rows = Math.ceil(n / ROW);
        const data = new Uint32Array(rows * ROW * 8), dst = new Uint8Array(data.buffer);
        if (info.layout === 'planes') {             // the file stores byte b of every record together
          for (let b = 0; b < 32; b++) for (let i = 0, off = b * n; i < n; i++) dst[32 * i + b] = src[off + i];
        } else dst.set(src.subarray(0, n * 32));
        sc.tex = gl.createTexture();
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, sc.tex);
        for (const k of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, k, gl.NEAREST);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32UI, ROW * 2, rows, 0, gl.RGBA_INTEGER, gl.UNSIGNED_INT, data);
        sc.count = n;
        prog.style.display = 'none';
      })();
      return sc.ready;
    }

    async function setMethod(m) {
      const key = st.key;
      for (const b of seg.children) b.classList.toggle('on', b.dataset.m === m);
      try { await load(m); } catch (err) { delete st.scenes[m]; prog.style.display = 'none'; fail(String(err.message || err)); return; }
      if (st.key !== key) return;
      st.method = m;
      badge.textContent = st.info.methods[m].label;
      badge.dataset.m = m;
      changed();
    }

    function goTo(v, dur) {
      st.sway = false;
      const c = st.cam;
      let yaw = v.yaw;
      while (yaw - c.yaw > 180) yaw -= 360;
      while (yaw - c.yaw < -180) yaw += 360;
      st.tween = { t0: performance.now(), dur: dur || 800, from: { yaw: c.yaw, el: c.el, dist: c.dist, off: c.off.slice() },
                   to: { yaw: yaw, el: v.el, dist: v.dist, off: (v.off || st.info.view.home.off).slice() } };
    }

    function wire() {
      const pts = new Map();
      let mode = 0, pinch = 0;
      const stop = () => { st.sway = false; st.tween = null; hint.classList.add('off'); };
      const rotate = (dx, dy) => {
        st.cam.yaw -= dx / canvas.clientWidth * 180;
        st.cam.el = clamp(st.cam.el + dy / canvas.clientHeight * 100, st.info.view.el[0], st.info.view.el[1]);
      };
      const pan = (dx, dy) => {
        const ps = pose(st.method), E = st.ego[st.method], k = st.cam.dist / ((canvas.clientWidth / 2) / Math.tan(st.info.view.hfov * RAD / 2));
        const w = add(add([0, 0, 0], ps.x, -dx * k), ps.y, -dy * k);
        st.cam.off = [st.cam.off[0] + dot(w, E.f), st.cam.off[1] + dot(w, E.right), st.cam.off[2] + dot(w, E.up)];
      };
      const zoom = (f) => { st.cam.dist = clamp(st.cam.dist * f, st.info.view.dist[0], st.info.view.dist[1]); };
      canvas.addEventListener('pointerdown', function (e) {
        if (!st.method) return;
        canvas.setPointerCapture(e.pointerId);
        pts.set(e.pointerId, [e.clientX, e.clientY]);
        mode = e.button === 2 || e.shiftKey || e.ctrlKey || e.metaKey ? 2 : 1;
        pinch = 0;
        stop();
      });
      canvas.addEventListener('pointermove', function (e) {
        const p = pts.get(e.pointerId);
        if (!p || !st.method) return;
        const dx = e.clientX - p[0], dy = e.clientY - p[1];
        pts.set(e.pointerId, [e.clientX, e.clientY]);
        if (pts.size === 1) { if (mode === 2) pan(dx, dy); else rotate(dx, dy); } else if (pts.size === 2) {
          const [a, b] = Array.from(pts.values()), d = Math.hypot(a[0] - b[0], a[1] - b[1]);
          if (pinch) zoom(pinch / Math.max(d, 1));
          pinch = d;
          pan(dx / 2, dy / 2);
        }
        changed();
      });
      for (const type of ['pointerup', 'pointercancel']) canvas.addEventListener(type, function (e) { pts.delete(e.pointerId); pinch = 0; });
      canvas.addEventListener('wheel', function (e) {
        if (!st.method) return;
        e.preventDefault();
        stop();
        zoom(Math.exp((e.deltaMode === 1 ? 16 : 1) * e.deltaY * 0.0015));
        changed();
      }, { passive: false });
      canvas.addEventListener('contextmenu', function (e) { e.preventDefault(); });
      canvas.addEventListener('dblclick', function () { if (st.method) goTo(st.info.view.home, 600); });
      slider.addEventListener('input', function () { st.playing = false; play.textContent = '▶'; setFrame(+slider.value); });
      play.addEventListener('click', function () { st.playing = !st.playing; play.textContent = st.playing ? '❚❚' : '▶'; });
      seg.addEventListener('click', function (e) { const b = e.target.closest('button'); if (b && st.live) setMethod(b.dataset.m); });
      views.addEventListener('click', function (e) { const b = e.target.closest('button'); if (b && st.method) { hint.classList.add('off'); goTo(st.info.views[+b.dataset.i]); } });
      new ResizeObserver(function () { st.dirty = true; }).observe(stage);
    }

    // scene = one clip with both methods; switching frees the previous clip's GPU data
    async function setScene(key) {
      for (const m in st.scenes) {
        const sc = st.scenes[m];
        if (gl && sc.tex) gl.deleteTexture(sc.tex);
      }
      st.scenes = {};
      st.method = null;
      st.key = key;
      for (const b of thumbs.children) b.classList.toggle('on', b.dataset.key === key);
      const info = await (await fetch(base + key + '/scene.json')).json();
      if (st.key !== key) return;
      st.info = info;
      st.ego = {};
      for (const m of info.order) st.ego[m] = egoFrame(info.methods[m].c2w);
      st.cam = { yaw: info.view.home.yaw, el: info.view.home.el, dist: info.view.home.dist, off: info.view.home.off.slice() };
      st.tween = null;
      st.frame = info.first;                      // the first frames listed in info.first are left out, as in the videos
      slider.min = info.first;
      slider.max = info.frames - 1;
      slider.value = st.frame;
      flabel.textContent = 'frame ' + (st.frame + 1) + ' / ' + info.frames;
      seg.textContent = '';
      for (const m of info.order) {
        const b = el('button', m === info.order[0] ? 'on' : '', info.methods[m].label);
        b.type = 'button'; b.dataset.m = m;
        seg.append(b);
      }
      views.textContent = '';
      info.views.forEach(function (v, i) { const b = el('button', '', v.label); b.type = 'button'; b.dataset.i = i; views.append(b); });
      poster.src = base + key + '/' + info.poster;
      note.textContent = 'Downloads about ' + (info.methods[info.order[0]].bytes / 1e6).toFixed(0) + ' MB per scene and method. Needs WebGL 2.';
      if (st.live) await setMethod(info.order[0]);
    }

    fetch(base + 'index.json').then(function (r) { return r.json(); }).then(async function (list) {
      st.list = list;
      if (list.length > 1) {
        for (const s of list) {
          // the scene picker plays each clip's input video, so the obstruction is visible before a scene is opened
          const media = s.video ? '<video muted loop playsinline preload="metadata" poster="' + base + s.key + '/' + s.thumb + '" src="' + base + s.key + '/' + s.video + '"></video>'
                                : '<img alt="" loading="lazy" src="' + base + s.key + '/' + s.thumb + '">';
          const b = el('button', '', media + '<span>' + s.label + '</span>');
          b.type = 'button'; b.dataset.key = s.key;
          b.setAttribute('aria-label', s.label + ': input video');
          thumbs.append(b);
        }
        const vids = thumbs.querySelectorAll('video');
        if (vids.length) {
          new IntersectionObserver(function (entries) {
            for (const e of entries) for (const v of vids) { if (e.isIntersecting) v.play().catch(function () {}); else v.pause(); }
          }, { threshold: 0.1 }).observe(thumbs);
        }
        thumbs.addEventListener('click', function (e) { const b = e.target.closest('button'); if (b && b.dataset.key !== st.key) setScene(b.dataset.key); });
      }
      await setScene(opts.scene || list[0].key);
      loadBtn.addEventListener('click', async function () {
        loadBtn.disabled = true;
        try { initGL(); } catch (err) { fail(String(err.message || err)); return; }
        wire();
        resize();
        cover.style.display = 'none';
        poster.style.display = 'none';
        root.classList.add('live');
        st.live = true;
        t0 = performance.now();
        requestAnimationFrame(loop);
        await setMethod(st.info.order[0]);
      });
      if (opts.autoload) loadBtn.click();
    }).catch(function (err) { fail('Could not load the scene: ' + (err.message || err)); });

    return {
      state: st,
      snapshot: function () {                      // for automated checks: the picture including the camera rig
        resize(); draw();
        const c = document.createElement('canvas');
        c.width = W; c.height = H;
        const x = c.getContext('2d');
        x.drawImage(canvas, 0, 0);
        x.drawImage(rig, 0, 0);
        return c.toDataURL('image/png');
      },
      set: function (o) {
        if (o.cam) { st.cam = Object.assign({}, st.cam, o.cam); st.sway = false; }
        if ('frame' in o) setFrame(o.frame); else changed();
      },
    };
  }

  window.AGT4D = { mount: mount };
})();
