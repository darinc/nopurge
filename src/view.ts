import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { Estimate } from './core/estimate.ts';

const LUT_WIDTH = 2048;

// Every point on the model knows how much filament had been used when it was printed. The
// colour comes from a lookup table over filament used, so recolouring never touches geometry.
const colour = /* glsl */ `
  uniform sampler2D lut;
  uniform float lutStep;
  uniform vec3 key;
  vec3 lookup(float i) { int n = int(i); return texelFetch(lut, ivec2(n % ${LUT_WIDTH}, n / ${LUT_WIDTH}), 0).rgb; }
  vec4 shade(float used, vec3 normal, vec3 toEye) {
    float at = max(used, 0.0) / lutStep;
    vec3 base = mix(lookup(floor(at)), lookup(floor(at) + 1.0), fract(at));
    vec3 n = normalize(normal);
    float light = 0.42 + 0.2 * n.z + 0.62 * max(dot(n, key), 0.0);
    float gloss = pow(max(dot(n, normalize(key + toEye)), 0.0), 28.0) * 0.16;
    vec4 result = vec4(base * light + gloss, 1.0);
    return linearToOutputTexel(result);
  }`;

const wallMaterial = () => new THREE.ShaderMaterial({
  side: THREE.DoubleSide,
  uniforms: { lut: { value: null }, lutStep: { value: 1 }, key: { value: new THREE.Vector3() } },
  vertexShader: /* glsl */ `
    attribute vec4 ends;   // ax, ay, bx, by
    attribute vec4 span;   // bottom z, top z, filament used at a and b
    varying float vUsed; varying float vAcross; varying vec3 vNormal2; varying vec3 vWorld;
    void main() {
      vec2 along = ends.zw - ends.xy;
      vec3 p = vec3(mix(ends.xy, ends.zw, position.x), mix(span.x, span.y, position.y));
      vUsed = mix(span.z, span.w, position.x);
      vAcross = position.y * 2.0 - 1.0;
      vNormal2 = vec3(along.y, -along.x, 0.0) / max(length(along), 1e-6);
      vWorld = p;
      gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);
    }`,
  fragmentShader: /* glsl */ `
    varying float vUsed; varying float vAcross; varying vec3 vNormal2; varying vec3 vWorld;
    ${colour}
    void main() {
      // Each layer is a rounded bead. Flatten it out once layers get smaller than a few pixels.
      float round = 0.75 * (1.0 - smoothstep(0.35, 1.1, fwidth(vAcross)));
      gl_FragColor = shade(vUsed, vec3(vNormal2.xy, vAcross * round), normalize(cameraPosition - vWorld));
    }`,
});

const flatMaterial = () => new THREE.ShaderMaterial({
  uniforms: { lut: { value: null }, lutStep: { value: 1 }, key: { value: new THREE.Vector3() } },
  vertexShader: /* glsl */ `
    attribute vec2 info;   // filament used, +1 up or -1 down
    varying float vUsed; varying float vUp; varying vec3 vWorld;
    void main() {
      vUsed = info.x; vUp = info.y; vWorld = position;
      gl_Position = projectionMatrix * viewMatrix * vec4(position, 1.0);
    }`,
  fragmentShader: /* glsl */ `
    varying float vUsed; varying float vUp; varying vec3 vWorld;
    ${colour}
    void main() { gl_FragColor = shade(vUsed, vec3(0.0, 0.0, vUp), normalize(cameraPosition - vWorld)); }`,
});

export class View {
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera(28, 1, 1, 4000);
  private controls: OrbitControls;
  private model = new THREE.Group();
  private walls = wallMaterial();
  private flats = flatMaterial();
  private box = new THREE.Box3();
  private segments: Float32Array = new Float32Array();
  private queued = false;
  private canvas: HTMLCanvasElement;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    this.camera.up.set(0, 0, 1);
    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.enablePan = false;
    this.controls.addEventListener('change', () => this.draw());
    this.controls.listenToKeyEvents(canvas);
    this.scene.add(this.model);
    new ResizeObserver(() => this.resize()).observe(canvas.parentElement!);
    this.resize();
  }

  show(e: Estimate) {
    this.clear();
    const quad = new THREE.InstancedBufferGeometry();
    quad.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0], 3));
    quad.setIndex([0, 1, 2, 0, 2, 3]);
    const segments = new THREE.InstancedInterleavedBuffer(e.wallSegments, 8);
    quad.setAttribute('ends', new THREE.InterleavedBufferAttribute(segments, 4, 0));
    quad.setAttribute('span', new THREE.InterleavedBufferAttribute(segments, 4, 4));
    quad.instanceCount = e.wallSegments.length / 8;
    const flat = new THREE.BufferGeometry();
    const corners = new THREE.InterleavedBuffer(e.flats, 5);
    flat.setAttribute('position', new THREE.InterleavedBufferAttribute(corners, 3, 0));
    flat.setAttribute('info', new THREE.InterleavedBufferAttribute(corners, 2, 3));
    for (const mesh of [new THREE.Mesh(quad, this.walls), new THREE.Mesh(flat, this.flats)]) {
      mesh.frustumCulled = false;
      this.model.add(mesh);
    }

    const box = new THREE.Box3();
    const s = e.wallSegments;
    for (let i = 0; i < s.length; i += 8) box.expandByPoint(new THREE.Vector3(s[i], s[i + 1], s[i + 5]));
    box.min.z = 0;
    const centre = box.getCenter(new THREE.Vector3()), radius = box.getSize(new THREE.Vector3()).length() / 2;
    const shadow = new THREE.Mesh(new THREE.CircleGeometry(radius * 1.5, 64), new THREE.ShaderMaterial({
      transparent: true, depthWrite: false,
      vertexShader: 'varying vec2 at; void main() { at = uv * 2.0 - 1.0; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
      fragmentShader: 'varying vec2 at; void main() { gl_FragColor = vec4(0.05, 0.05, 0.07, 0.34 * pow(max(1.0 - length(at), 0.0), 1.6)); }',
    }));
    shadow.position.set(centre.x, centre.y, -0.05);
    this.model.add(shadow);

    this.box = box;
    this.segments = s;
    this.frame();
  }
  /** Look at the model from the front left, as close as fits. Flat models are seen from higher up. */
  private frame() {
    const { min, max } = this.box, centre = this.box.getCenter(new THREE.Vector3());
    const size = max.clone().sub(min), flat = 1 - Math.min(1, size.z / Math.max(size.x, size.y) / 0.6);
    const away = new THREE.Vector3(0.42 - 0.17 * flat, -0.82, 0.42 + 1.1 * flat).normalize();
    const right = new THREE.Vector3(0, 0, 1).cross(away).normalize(), up = away.clone().cross(right);
    const tall = Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2)) * 0.76, wide = Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2)) * this.camera.aspect * 0.88;
    let distance = 0;
    const s = this.segments, corner = new THREE.Vector3();
    for (let i = 0; i < s.length; i += 8 * Math.ceil(s.length / 160_000)) {
      corner.set(s[i], s[i + 1], s[i + 5]).sub(centre);
      distance = Math.max(distance, corner.dot(away) + Math.max(Math.abs(corner.dot(right)) / wide, Math.abs(corner.dot(up)) / tall));
    }
    const radius = min.distanceTo(max) / 2;
    this.controls.target.copy(centre);
    this.camera.position.copy(centre).addScaledVector(away, distance);
    this.camera.near = radius / 50;
    this.camera.far = distance * 10;
    this.controls.minDistance = radius * 0.6;
    this.controls.maxDistance = distance * 2;
    this.camera.updateProjectionMatrix();
    this.controls.update();
    this.draw();
  }

  /** `rgb` holds linear colour triples, one every `step` mm of filament. */
  paint(rgb: Float32Array, step: number) {
    const count = rgb.length / 3, height = Math.ceil((count + 1) / LUT_WIDTH);
    const data = new Float32Array(LUT_WIDTH * height * 4);
    for (let i = 0; i < LUT_WIDTH * height; i++) {
      const from = Math.min(i, count - 1) * 3;
      data[i * 4] = rgb[from]; data[i * 4 + 1] = rgb[from + 1]; data[i * 4 + 2] = rgb[from + 2]; data[i * 4 + 3] = 1;
    }
    const texture = new THREE.DataTexture(data, LUT_WIDTH, height, THREE.RGBAFormat, THREE.FloatType);
    texture.needsUpdate = true;
    this.walls.uniforms.lut.value?.dispose();
    for (const m of [this.walls, this.flats]) { m.uniforms.lut.value = texture; m.uniforms.lutStep.value = step; }
    this.draw();
  }

  clear() {
    for (const child of [...this.model.children] as THREE.Mesh[]) {
      child.geometry.dispose();
      if (child.material !== this.walls && child.material !== this.flats) (child.material as THREE.Material).dispose();
      this.model.remove(child);
    }
    this.draw();
  }

  private resize() {
    const { clientWidth: w, clientHeight: h } = this.canvas.parentElement!;
    if (!w || !h) return;
    this.renderer.setSize(w, h, false);
    const was = this.camera.aspect;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    if (this.model.children.length && Math.abs(was - this.camera.aspect) > 0.2) this.frame();
    this.draw();
  }

  private draw() {
    if (this.queued) return;
    this.queued = true;
    requestAnimationFrame(() => {
      this.queued = false;
      // The key light follows the camera, a little up and to the left, so every side is readable.
      const m = this.camera.matrixWorld.elements;
      const key = new THREE.Vector3(m[8], m[9], m[10]).addScaledVector(new THREE.Vector3(m[4], m[5], m[6]), 0.55)
        .addScaledVector(new THREE.Vector3(m[0], m[1], m[2]), -0.5).normalize();
      this.walls.uniforms.key.value.copy(key);
      this.flats.uniforms.key.value.copy(key);
      this.renderer.render(this.scene, this.camera);
    });
  }
}
