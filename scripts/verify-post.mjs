import assert from 'node:assert/strict';
import * as THREE from 'three';
import { WebGPURenderer } from 'three/webgpu';

import {
  DEFAULT_POST_PROCESSING_PARAMETERS,
  createGeneratedPostPresetDocument,
  createPostGeneratorRecipe,
  createPostProcessingPipeline,
  isPostProcessingEnabled,
  parsePostGeneratorRecipe,
  registerPostGeneratorFamily,
  resolvePostGeneratorRecipe,
  serializePostGeneratorRecipe,
} from '../src/post/index.js';

assert.equal(DEFAULT_POST_PROCESSING_PARAMETERS.vignetteRadius, 0.55,
  'enabling the vignette at defaults must begin inside the visible frame');

const resizeCalls = [];
const rendererProbe = {
  setPixelRatio: (value) => resizeCalls.push(['pixelRatio', value]),
  setSize: (width, height) => resizeCalls.push(['size', width, height]),
};
const pipeline = createPostProcessingPipeline({
  camera: new THREE.PerspectiveCamera(),
  height: 180,
  pixelRatio: 1,
  renderer: rendererProbe,
  scene: new THREE.Scene(),
  settings: { preset: 'off' },
  width: 320,
});
pipeline.setSize(640, 360, 2);
assert.deepEqual(resizeCalls, [],
  'post target resize must not mutate a host-owned renderer by default');
assert.ok(pipeline.compositeCamera?.isCamera,
  'the composite camera must be public for diagnostics/compilation');
pipeline.dispose();

const ownedPipeline = createPostProcessingPipeline({
  camera: new THREE.PerspectiveCamera(),
  height: 180,
  ownsRenderer: true,
  pixelRatio: 1,
  renderer: rendererProbe,
  scene: new THREE.Scene(),
  settings: { preset: 'off' },
  width: 320,
});
ownedPipeline.setSize(800, 450, 1.5);
assert.deepEqual(resizeCalls, [['pixelRatio', 1.5], ['size', 800, 450]],
  'renderer resize remains available through explicit ownership');
ownedPipeline.dispose();

const recipe = createPostGeneratorRecipe('verification', {
  seed: 42,
  locks: ['parameters.exposure'],
  configuration: { parameters: { exposure: 1.07 } },
});
const a = resolvePostGeneratorRecipe(recipe);
const b = resolvePostGeneratorRecipe(recipe);
assert.deepEqual(a.features, b.features);
assert.equal(a.parameters.exposure, 1.07);

const serialized = serializePostGeneratorRecipe(recipe);
const parsed = parsePostGeneratorRecipe(serialized);
assert.equal(parsed.ok, true);
assert.deepEqual(parsed.value, recipe);

const signatures = new Set();
for (let seed = 1; seed <= 10_000; seed += 1) {
  const generated = resolvePostGeneratorRecipe({ ...recipe, seed });
  assert.equal(Number.isFinite(generated.parameters.exposure), true);
  assert.ok(generated.parameters.bloomLevels <= 5);
  signatures.add(JSON.stringify({
    features: generated.features,
    parameters: {
      bloomRadius: generated.parameters.bloomRadius,
      contrast: generated.parameters.contrast,
      saturation: generated.parameters.saturation,
      warmth: generated.parameters.warmth,
    },
  }));
}
assert.ok(signatures.size > 9_500, `expected diverse results, got ${signatures.size}`);

registerPostGeneratorFamily('verification-custom', {
  basePreset: 'off',
  domains: {
    features: { enabled: { $type: 'constant', value: true } },
    parameters: { exposure: { $type: 'range', min: 0.9, max: 0.9 } },
  },
});
const custom = resolvePostGeneratorRecipe(createPostGeneratorRecipe('custom', {
  family: 'verification-custom', seed: 1,
}));
assert.equal(custom.features.enabled, true);
assert.equal(custom.parameters.exposure, 0.9);

const mobile = resolvePostGeneratorRecipe(recipe, { quality: 'mobile' });
assert.equal(mobile.features.motionBlur, false);
assert.equal(mobile.features.screenOutline, false);
assert.equal(mobile.parameters.bloomMode, 'single');

const preset = createGeneratedPostPresetDocument(recipe);
assert.equal(preset.type, 'toonlab/post-processing-preset');
assert.equal('lutMap' in (preset.settings.parameters ?? {}), false);

// Wave 0 mobile-GPU regressions:
// 1) Non-AA renderer automatically disables 4x MSAA on the intermediate post RT
//    and skips allocating the Float32 depth RT when no depth feature is active.
const nonAaPipeline = createPostProcessingPipeline({
  camera: new THREE.PerspectiveCamera(),
  height: 844,
  pixelRatio: 1.25,
  renderer: {
    ...rendererProbe,
    getContextAttributes: () => ({ antialias: false }),
  },
  scene: new THREE.Scene(),
  settings: {
    features: { enabled: true, screenOutline: true, vignette: true },
    parameters: { outlineDepthStrength: 0, outlineLumaStrength: 0.4, outlineStrength: 0.6 },
  },
  width: 390,
});
assert.equal(nonAaPipeline.target.samples, 0,
  'non-AA renderer must disable MSAA on the post color target');
assert.equal(nonAaPipeline.target.width, Math.round(390 * 1.25),
  'post target width must be rounded to an integer pixel size');
assert.equal(nonAaPipeline.stats().depthTargetAllocated, false,
  'screenOutline with outlineDepthStrength=0 must not allocate Float32 depth RT');
assert.equal(nonAaPipeline.stats().scenePasses, 1,
  'screenOutline with outlineDepthStrength=0 must not run a 2nd scene depth pass');
// Enabling depth outline allocates the depth RT lazily, and disabling releases it.
nonAaPipeline.setSettings({
  features: { enabled: true, screenOutline: true },
  parameters: { outlineDepthStrength: 0.5, outlineStrength: 0.8 },
});
assert.equal(nonAaPipeline.stats().depthTargetAllocated, true,
  'enabling outlineDepthStrength > 0 lazily allocates the depth RT');
assert.equal(nonAaPipeline.stats().scenePasses, 2);
nonAaPipeline.setSettings({
  features: { enabled: true, atmosphere: true },
  parameters: { atmosphereStrength: 0, atmosphereGlowStrength: 1 },
});
assert.equal(nonAaPipeline.stats().depthTargetAllocated, true,
  'atmosphere glow-only mode still reads viewDistance and must allocate the depth RT');
nonAaPipeline.setSettings({ features: { enabled: true, vignette: true } });
assert.equal(nonAaPipeline.stats().depthTargetAllocated, false,
  'disabling depth-consuming features releases the Float32 depth RT');
nonAaPipeline.dispose();

// 2) Explicit samples & UnsignedByteType override works regardless of renderer AA.
const explicitPipeline = createPostProcessingPipeline({
  camera: new THREE.PerspectiveCamera(),
  height: 400,
  pixelRatio: 1,
  renderer: { ...rendererProbe, getContextAttributes: () => ({ antialias: true }) },
  samples: 0,
  scene: new THREE.Scene(),
  settings: { features: { enabled: true, vignette: true } },
  targetType: THREE.UnsignedByteType,
  width: 200,
});
assert.equal(explicitPipeline.target.samples, 0);
assert.equal(explicitPipeline.target.texture.type, THREE.UnsignedByteType);
explicitPipeline.dispose();

// 3) Audit regressions:
//    a) WebGPURenderer exposes `samples: 0` when antialias: false (no getContextAttributes).
const webgpuNonAaPipeline = createPostProcessingPipeline({
  camera: new THREE.PerspectiveCamera(),
  height: 128,
  pixelRatio: 1,
  renderer: { ...rendererProbe, samples: 0 },
  scene: new THREE.Scene(),
  settings: { features: { enabled: true, vignette: true } },
  width: 128,
});
assert.equal(webgpuNonAaPipeline.target.samples, 0,
  'WebGPURenderer samples=0 must produce 0-sample post color target');
//    b) Fallback textures for tDepth / tBloom / tLut / tCharacterMask / tDiffuse
//       must have distinct UUIDs so Three.js TSL never aliases bindings on live retuning,
//       and tDepth fallback must be FloatType + NearestFilter to match SceneDepthColor.
const cu = webgpuNonAaPipeline.compositeMaterial.uniforms;
const uuids = new Set([
  cu.tDiffuse.value.uuid,
  cu.tDepth.value.uuid,
  cu.tBloom.value.uuid,
  cu.tCharacterMask.value.uuid,
  cu.tLut.value.uuid,
]);
assert.equal(uuids.size, 5, 'all five composite sampler slots must have unique initial texture UUIDs');
assert.equal(cu.tDepth.value.type, THREE.FloatType, 'fallback tDepth must be FloatType');
assert.equal(cu.tDepth.value.minFilter, THREE.NearestFilter, 'fallback tDepth must use NearestFilter');
assert.equal(cu.tDepth.value.magFilter, THREE.NearestFilter, 'fallback tDepth must use NearestFilter');
//    b2) Linear-filtered fallback textures (Finding 4) so live-enabling pyramid
//        bloom emits textureSampleLevel identical to starting with bloom active.
for (const slot of ['tBloom', 'tDiffuse', 'tCharacterMask', 'tLut']) {
  assert.equal(cu[slot].value.minFilter, THREE.LinearFilter, `fallback ${slot} must use LinearFilter`);
  assert.equal(cu[slot].value.magFilter, THREE.LinearFilter, `fallback ${slot} must use LinearFilter`);
  assert.equal(cu[slot].value.generateMipmaps, false, `fallback ${slot} must disable mipmaps`);
}
{
  const prevGPUShaderStage = globalThis.GPUShaderStage;
  globalThis.GPUShaderStage = globalThis.GPUShaderStage ?? { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
  try {
    const stubCanvas = { width: 128, height: 128, style: {}, addEventListener() {}, removeEventListener() {} };
    const wgslRenderer = new WebGPURenderer({ antialias: false, canvas: stubCanvas });
    wgslRenderer.backend.device = {
      features: new Set(),
      limits: {
        maxUniformBufferBindingSize: 65536,
        maxStorageBufferBindingSize: 134217728,
        maxSampledTexturesPerShaderStage: 16,
        maxSamplersPerShaderStage: 16,
      },
      createBindGroupLayout: (desc) => ({ entries: desc.entries }),
    };
    wgslRenderer.backend.hasFeature = () => false;
    wgslRenderer.hasFeature = () => false;
    wgslRenderer.hasCompatibility = () => false;

    const compileComposite = (material) => {
      const mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material);
      const builder = wgslRenderer.backend.createNodeBuilder(mesh, wgslRenderer);
      builder.scene = new THREE.Scene();
      builder.camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
      builder.material = material;
      builder.build();
      const sampled = [];
      for (const bg of builder.getBindings()) {
        const entries = wgslRenderer.backend.bindingUtils._createLayoutEntries(bg);
        for (let i = 0; i < bg.bindings.length; i += 1) {
          if (bg.bindings[i].isSampledTexture) {
            sampled.push({
              binding: bg.bindings[i],
              sampleType: entries[i].texture?.sampleType ?? 'float',
            });
          }
        }
      }
      return { fragmentShader: builder.fragmentShader, sampled };
    };

    const warmupCompile = compileComposite(webgpuNonAaPipeline.compositeMaterial);
    const warmupBloom = warmupCompile.sampled.find((s) => s.binding.texture.name === 'PostProcessing.Fallback.bloom');
    assert.ok(warmupBloom, 'warmup composite must bind tBloom slot');
    assert.ok(
      warmupCompile.fragmentShader.includes(`textureSampleLevel( ${warmupBloom.binding.name}, ${warmupBloom.binding.name}_sampler`),
      'live-enabled pyramid bloom must emit linear textureSampleLevel (not nearest textureLoad)',
    );
    assert.equal(
      warmupCompile.fragmentShader.includes(`textureLoad( ${warmupBloom.binding.name},`),
      false,
      'tBloom must not emit nearest-neighbor textureLoad at warmup',
    );
    const warmupDepth = warmupCompile.sampled.find((s) => s.binding.texture.name === 'PostProcessing.FallbackDepth');
    assert.equal(warmupDepth?.sampleType, 'unfilterable-float',
      'depth fallback must retain unfilterable-float layout without float32-filterable');
  } finally {
    if (prevGPUShaderStage === undefined) delete globalThis.GPUShaderStage;
    else globalThis.GPUShaderStage = prevGPUShaderStage;
  }
}
webgpuNonAaPipeline.dispose();

//    c) FloatType color target reports 16 bytes/pixel in renderTargetBytesApprox.
const floatPipeline = createPostProcessingPipeline({
  camera: new THREE.PerspectiveCamera(),
  height: 128,
  pixelRatio: 1,
  renderer: { ...rendererProbe, samples: 0 },
  samples: 0,
  scene: new THREE.Scene(),
  settings: { features: { enabled: true, vignette: true } },
  targetType: THREE.FloatType,
  width: 128,
});
assert.equal(floatPipeline.stats().renderTargetBytesApprox, 128 * 128 * 16,
  'FloatType color target must account for 16 bytes/pixel');
floatPipeline.dispose();

//    d) WebGPU MSAA sample reporting & color storage accounting (Finding 7):
//       samples=2 resolves to single-sample (0, 1x color bytes); samples=4 accounts
//       for 4x MSAA + 1x resolve = 5x color bytes.
{
  const stubCanvas = { width: 128, height: 128, style: {}, addEventListener() {}, removeEventListener() {} };
  const nativeWebGPURenderer = new WebGPURenderer({ antialias: true, canvas: stubCanvas });
  for (const [requested, expectedSamples, expectedBytes] of [
    [0, 0, 128 * 128 * 8],
    [2, 0, 128 * 128 * 8],
    [4, 4, 128 * 128 * 8 * 5],
  ]) {
    const p = createPostProcessingPipeline({
      camera: new THREE.PerspectiveCamera(),
      height: 128,
      pixelRatio: 1,
      renderer: nativeWebGPURenderer,
      samples: requested,
      scene: new THREE.Scene(),
      settings: { features: { enabled: true, vignette: true } },
      width: 128,
    });
    assert.equal(p.target.samples, expectedSamples,
      `WebGPU target.samples for requested=${requested} must match effective samples`);
    assert.equal(p.stats().samples, expectedSamples,
      `WebGPU stats().samples for requested=${requested} must match backend sample count`);
    assert.equal(p.stats().renderTargetBytesApprox, expectedBytes,
      `WebGPU color byte estimate for samples=${requested} must include MSAA + resolve planes`);
    p.dispose();
  }

  const webgl2FallbackRenderer = new WebGPURenderer({ antialias: true, canvas: stubCanvas, forceWebGL: true });
  const gl2Msaa2 = createPostProcessingPipeline({
    camera: new THREE.PerspectiveCamera(),
    height: 128,
    pixelRatio: 1,
    renderer: webgl2FallbackRenderer,
    samples: 2,
    scene: new THREE.Scene(),
    settings: { features: { enabled: true, vignette: true } },
    width: 128,
  });
  assert.equal(gl2Msaa2.stats().samples, 2, 'WebGL2 backend supports 2x MSAA');
  assert.equal(gl2Msaa2.stats().renderTargetBytesApprox, 128 * 128 * 8 * 3,
    'WebGL2 2x MSAA accounts for 2x MSAA renderbuffer + 1x resolve texture');
  gl2Msaa2.dispose();
}

//    e) Bloom pyramid memory accounting sums actual mip target dimensions (Finding 8):
//       128x128 with 5 pyramid levels allocates 9 RGBA16F targets totaling 87,168 bytes.
{
  const submittedBloomTargets = new Set();
  let currentTarget = null;
  const bloomRenderer = {
    ...rendererProbe,
    samples: 0,
    getRenderTarget: () => currentTarget,
    setRenderTarget: (rt) => {
      currentTarget = rt;
      if (rt?.texture?.name?.startsWith('PostProcessing.Bloom')) submittedBloomTargets.add(rt);
    },
    clear: () => {},
    render: () => {},
  };
  const bloomPipeline = createPostProcessingPipeline({
    camera: new THREE.PerspectiveCamera(),
    height: 128,
    pixelRatio: 1,
    renderer: bloomRenderer,
    samples: 0,
    scene: new THREE.Scene(),
    settings: {
      features: { bloom: true, enabled: true },
      parameters: { bloomLevels: 5, bloomMode: 'pyramid', bloomStrength: 0.35 },
    },
    width: 128,
  });
  const baseBytes = bloomPipeline.stats().renderTargetBytesApprox;
  assert.equal(baseBytes, 128 * 128 * 8);
  bloomPipeline.render(0.016);
  let expectedBloomBytes = 0;
  for (const rt of submittedBloomTargets) expectedBloomBytes += rt.width * rt.height * 8;
  assert.equal(submittedBloomTargets.size, 9);
  assert.equal(expectedBloomBytes, 87_168);
  assert.equal(bloomPipeline.stats().bloomTargets, 9);
  assert.equal(
    bloomPipeline.stats().renderTargetBytesApprox - baseBytes,
    expectedBloomBytes,
    'bloom memory estimate must sum actual allocated mip target dimensions (87,168 bytes)',
  );
  bloomPipeline.dispose();
}

// 4) Round-3 audit regressions:
//    a) Finding 1 (P1): Live-enabling a Float32 2D-strip color LUT on native
//       WebGPU without `float32-filterable` must stay layout-compatible with
//       the warmup-compiled filterable `float` / `textureSampleLevel` binding.
{
  const prevGPUShaderStage = globalThis.GPUShaderStage;
  globalThis.GPUShaderStage = globalThis.GPUShaderStage ?? { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
  try {
    const createMockWebGPU = (float32Filterable) => {
      const features = new Set(float32Filterable ? ['float32-filterable'] : []);
      const stubCanvas = { width: 128, height: 128, style: {}, addEventListener() {}, removeEventListener() {} };
      const r = new WebGPURenderer({ antialias: false, canvas: stubCanvas });
      r.backend.device = {
        features,
        limits: {
          maxUniformBufferBindingSize: 65536,
          maxStorageBufferBindingSize: 134217728,
          maxSampledTexturesPerShaderStage: 16,
          maxSamplersPerShaderStage: 16,
        },
        createBindGroupLayout: (desc) => ({ entries: desc.entries }),
      };
      r.backend.hasFeature = (name) => features.has(name);
      r.hasFeature = (name) => features.has(name);
      r.hasCompatibility = () => false;
      return r;
    };

    const compileComposite = (r, material) => {
      const mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material);
      const builder = r.backend.createNodeBuilder(mesh, r);
      builder.scene = new THREE.Scene();
      builder.camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
      builder.material = material;
      builder.build();
      const sampled = [];
      for (const bg of builder.getBindings()) {
        const entries = r.backend.bindingUtils._createLayoutEntries(bg);
        for (let i = 0; i < bg.bindings.length; i += 1) {
          if (bg.bindings[i].isSampledTexture) {
            sampled.push({
              binding: bg.bindings[i],
              sampleType: entries[i].texture?.sampleType ?? 'float',
            });
          }
        }
      }
      return { fragmentShader: builder.fragmentShader, sampled };
    };

    const layoutCompatible = (sampleType, texType, float32Filterable) => (
      texType === THREE.FloatType && !float32Filterable
        ? sampleType === 'unfilterable-float'
        : sampleType === 'float' || sampleType === 'unfilterable-float'
    );

    const lutWidth = 16;
    const lutHeight = 4;
    const lutData = new Float32Array(lutWidth * lutHeight * 4);
    for (let i = 0; i < lutData.length; i += 4) {
      lutData[i] = 0.25;
      lutData[i + 1] = 0.5;
      lutData[i + 2] = 0.75;
      lutData[i + 3] = 1.0;
    }
    const float32Lut = new THREE.DataTexture(lutData, lutWidth, lutHeight, THREE.RGBAFormat, THREE.FloatType);
    float32Lut.name = 'TestFloat32Lut';
    float32Lut.minFilter = THREE.LinearFilter;
    float32Lut.magFilter = THREE.LinearFilter;
    float32Lut.generateMipmaps = false;
    float32Lut.needsUpdate = true;
    let sourceLutDisposals = 0;
    float32Lut.addEventListener('dispose', () => { sourceLutDisposals += 1; });

    const noF32Renderer = createMockWebGPU(false);
    const lutPipeline = createPostProcessingPipeline({
      camera: new THREE.PerspectiveCamera(),
      height: 128,
      pixelRatio: 1,
      renderer: noF32Renderer,
      scene: new THREE.Scene(),
      settings: { features: { enabled: true, vignette: true } },
      width: 128,
    });
    const warmup = compileComposite(noF32Renderer, lutPipeline.compositeMaterial);
    const warmupLut = warmup.sampled.find((s) => s.binding.texture.name === 'PostProcessing.Fallback.lut');
    assert.ok(warmupLut, 'warmup composite must bind tLut slot');
    assert.equal(warmupLut.sampleType, 'float');
    assert.ok(
      warmup.fragmentShader.includes(`textureSampleLevel( ${warmupLut.binding.name}, ${warmupLut.binding.name}_sampler`),
      'warmup tLut must emit linear textureSampleLevel',
    );

    // Live-enable the Float32 LUT on the already-compiled pipeline.
    lutPipeline.setSettings({
      features: { colorGrade: true, enabled: true, vignette: true },
      parameters: { lutMap: float32Lut, lutStrength: 0.85 },
    });
    warmupLut.binding.update();
    const convertedLut = warmupLut.binding.texture;
    assert.equal(convertedLut.type, THREE.HalfFloatType,
      'Float32 LUT without float32-filterable must upload as HalfFloatType');
    assert.equal(
      layoutCompatible(warmupLut.sampleType, convertedLut.type, false),
      true,
      'cached warmup tLut binding layout must accept the live-enabled LUT texture',
    );
    assert.equal(lutPipeline.compositeMaterial.uniforms.lutSize.value, 4);
    assert.equal(lutPipeline.compositeMaterial.uniforms.lutStrength.value, 0.85);
    assert.ok(Math.abs(THREE.DataUtils.fromHalfFloat(convertedLut.image.data[0]) - 0.25) < 1e-3);
    assert.ok(Math.abs(THREE.DataUtils.fromHalfFloat(convertedLut.image.data[1]) - 0.5) < 1e-3);
    assert.ok(Math.abs(THREE.DataUtils.fromHalfFloat(convertedLut.image.data[2]) - 0.75) < 1e-3);

    // Fresh compile with the same Float32 LUT must produce matching float / textureSampleLevel.
    const freshLutPipeline = createPostProcessingPipeline({
      camera: new THREE.PerspectiveCamera(),
      height: 128,
      pixelRatio: 1,
      renderer: noF32Renderer,
      scene: new THREE.Scene(),
      settings: {
        features: { colorGrade: true, enabled: true },
        parameters: { lutMap: float32Lut, lutStrength: 0.85 },
      },
      width: 128,
    });
    const fresh = compileComposite(noF32Renderer, freshLutPipeline.compositeMaterial);
    const freshLut = fresh.sampled.find((s) => s.binding.texture.name === 'TestFloat32Lut.HalfFloat');
    assert.ok(freshLut, 'fresh compile must bind the converted HalfFloat LUT');
    assert.equal(freshLut.sampleType, 'float');
    assert.ok(
      fresh.fragmentShader.includes(`textureSampleLevel( ${freshLut.binding.name}, ${freshLut.binding.name}_sampler`),
      'fresh compile with converted LUT must also emit textureSampleLevel',
    );
    freshLutPipeline.dispose();

    // Unchanged lutMap reuses cached HalfFloat texture; version bump rebuilds and disposes old copy.
    let convertedDisposals = 0;
    convertedLut.addEventListener('dispose', () => { convertedDisposals += 1; });
    lutPipeline.setSettings({
      features: { colorGrade: true, enabled: true, vignette: true },
      parameters: { exposure: 1.1, lutMap: float32Lut, lutStrength: 0.9 },
    });
    assert.equal(lutPipeline.compositeMaterial.uniforms.tLut.value, convertedLut,
      'unchanged Float32 LUT must reuse cached HalfFloat texture');
    assert.equal(convertedDisposals, 0);

    float32Lut.needsUpdate = true;
    lutPipeline.setSettings({
      features: { colorGrade: true, enabled: true, vignette: true },
      parameters: { lutMap: float32Lut, lutStrength: 0.9 },
    });
    const rebuiltLut = lutPipeline.compositeMaterial.uniforms.tLut.value;
    assert.notEqual(rebuiltLut, convertedLut, 'version bump must rebuild converted LUT');
    assert.equal(convertedDisposals, 1, 'rebuilding converted LUT must dispose old copy');
    let rebuiltDisposals = 0;
    rebuiltLut.addEventListener('dispose', () => { rebuiltDisposals += 1; });

    // Unconvertible GPU-only FloatType texture falls back safely instead of breaking layout.
    const gpuOnlyFloatLut = new THREE.Texture();
    gpuOnlyFloatLut.type = THREE.FloatType;
    lutPipeline.setSettings({
      features: { colorGrade: true, enabled: true },
      parameters: { lutMap: gpuOnlyFloatLut, lutStrength: 1.0 },
    });
    assert.equal(rebuiltDisposals, 1, 'replacing converted LUT must dispose previous copy');
    assert.equal(lutPipeline.compositeMaterial.uniforms.tLut.value.name, 'PostProcessing.Fallback.lut');
    assert.equal(lutPipeline.compositeMaterial.uniforms.lutSize.value, 0);
    assert.equal(lutPipeline.compositeMaterial.uniforms.lutStrength.value, 0);
    lutPipeline.dispose();
    assert.equal(sourceLutDisposals, 0, 'pipeline must never dispose caller-owned lutMap');

    // With float32-filterable or WebGL2 fallback, Float32 LUT is bound directly.
    const f32Renderer = createMockWebGPU(true);
    const f32Pipeline = createPostProcessingPipeline({
      camera: new THREE.PerspectiveCamera(),
      height: 128,
      pixelRatio: 1,
      renderer: f32Renderer,
      scene: new THREE.Scene(),
      settings: {
        features: { colorGrade: true, enabled: true },
        parameters: { lutMap: float32Lut, lutStrength: 0.75 },
      },
      width: 128,
    });
    assert.equal(f32Pipeline.compositeMaterial.uniforms.tLut.value, float32Lut,
      'native WebGPU with float32-filterable must retain Float32 LUT directly');
    f32Pipeline.dispose();

    const stubCanvas = { width: 128, height: 128, style: {}, addEventListener() {}, removeEventListener() {} };
    const webgl2Renderer = new WebGPURenderer({ antialias: false, canvas: stubCanvas, forceWebGL: true });
    const webgl2Pipeline = createPostProcessingPipeline({
      camera: new THREE.PerspectiveCamera(),
      height: 128,
      pixelRatio: 1,
      renderer: webgl2Renderer,
      scene: new THREE.Scene(),
      settings: {
        features: { colorGrade: true, enabled: true },
        parameters: { lutMap: float32Lut, lutStrength: 0.75 },
      },
      width: 128,
    });
    assert.equal(webgl2Pipeline.compositeMaterial.uniforms.tLut.value, float32Lut,
      'WebGL2 fallback must retain Float32 LUT directly');
    webgl2Pipeline.dispose();
    float32Lut.dispose();
  } finally {
    if (prevGPUShaderStage === undefined) delete globalThis.GPUShaderStage;
    else globalThis.GPUShaderStage = prevGPUShaderStage;
  }
}

//    b) Finding 6 (P2): Size-limited bloom pyramid (390x844, bloomLevels: 8 ->
//       clamped to 6 levels / 11 targets) must reuse targets across unchanged frames
//       with zero per-frame reallocation or disposal.
{
  const frameTargets = [[], []];
  let activeFrame = 0;
  let currentTarget = null;
  const renderer = {
    ...rendererProbe,
    samples: 0,
    getRenderTarget: () => currentTarget,
    setRenderTarget: (rt) => {
      currentTarget = rt;
      if (rt?.texture?.name?.startsWith('PostProcessing.Bloom')) {
        frameTargets[activeFrame].push(rt);
      }
    },
    clear: () => {},
    render: () => {},
  };
  const clampedBloomPipeline = createPostProcessingPipeline({
    camera: new THREE.PerspectiveCamera(),
    height: 844,
    pixelRatio: 1,
    renderer,
    samples: 0,
    scene: new THREE.Scene(),
    settings: {
      features: { bloom: true, enabled: true },
      parameters: { bloomLevels: 8, bloomMode: 'pyramid', bloomStrength: 0.4 },
    },
    width: 390,
  });
  activeFrame = 0;
  clampedBloomPipeline.render(0.016);
  const firstFrameSet = new Set(frameTargets[0]);
  assert.equal(firstFrameSet.size, 11,
    '390x844 with bloomLevels:8 clamps to 6 down + 5 up = 11 bloom targets');
  assert.equal(clampedBloomPipeline.stats().bloomTargets, 11,
    'stats().bloomTargets must match the 11 active clamped targets (no unused BloomUp5)');

  let secondFrameDisposals = 0;
  for (const rt of firstFrameSet) {
    rt.addEventListener('dispose', () => { secondFrameDisposals += 1; });
  }
  activeFrame = 1;
  clampedBloomPipeline.render(0.016);
  assert.equal(secondFrameDisposals, 0,
    'second unchanged frame must not dispose size-limited bloom targets');
  assert.deepEqual(frameTargets[1], frameTargets[0],
    'second unchanged frame must reuse exact bloom target instances');
  clampedBloomPipeline.dispose();
}

//    c) Finding 7 (P2): Color-draw exception restores host render target (and
//       cube face / mip level) immediately and across retries.
{
  let currentTarget = null;
  let activeCubeFace = 0;
  let activeMipLevel = 0;
  let shouldThrow = true;
  const errRenderer = {
    ...rendererProbe,
    samples: 0,
    getRenderTarget: () => currentTarget,
    getActiveCubeFace: () => activeCubeFace,
    getActiveMipmapLevel: () => activeMipLevel,
    setRenderTarget: (rt, face = 0, mip = 0) => {
      currentTarget = rt;
      activeCubeFace = face;
      activeMipLevel = mip;
    },
    clear: () => {},
    render: () => {
      if (shouldThrow && currentTarget?.texture?.name === 'PostProcessing.Color') {
        throw new Error('injected post color draw failure');
      }
    },
  };
  const errPipeline = createPostProcessingPipeline({
    camera: new THREE.PerspectiveCamera(),
    height: 128,
    pixelRatio: 1,
    renderer: errRenderer,
    samples: 0,
    scene: new THREE.Scene(),
    settings: { features: { enabled: true, vignette: true } },
    width: 128,
  });

  // From default framebuffer (null)
  assert.throws(() => errPipeline.render(0.016), /injected post color draw failure/);
  assert.equal(errRenderer.getRenderTarget(), null,
    'color-draw exception must restore default framebuffer (null)');
  shouldThrow = false;
  errPipeline.render(0.016);
  assert.equal(errRenderer.getRenderTarget(), null,
    'retry after color-draw exception must keep default framebuffer restored');

  // From cube render target at face 2, mip 1
  const cubeTarget = new THREE.WebGLCubeRenderTarget(32);
  errRenderer.setRenderTarget(cubeTarget, 2, 1);
  shouldThrow = true;
  assert.throws(() => errPipeline.render(0.016), /injected post color draw failure/);
  assert.equal(errRenderer.getRenderTarget(), cubeTarget);
  assert.equal(errRenderer.getActiveCubeFace(), 2);
  assert.equal(errRenderer.getActiveMipmapLevel(), 1);
  errPipeline.dispose();
  cubeTarget.dispose();
}

//    d) Finding 12 (P2): Atmosphere alone activates post-processing (depth prepass
//       and composite) without requiring features.enabled = true.
{
  assert.equal(
    isPostProcessingEnabled({
      preset: 'custom',
      features: { atmosphere: true },
      parameters: { atmosphereStrength: 0.5, atmosphereGlowStrength: 0, strength: 1 },
    }),
    true,
    'atmosphere fog alone must enable post-processing',
  );
  assert.equal(
    isPostProcessingEnabled({
      preset: 'custom',
      features: { atmosphere: true },
      parameters: { atmosphereStrength: 0, atmosphereGlowStrength: 0.75, strength: 1 },
    }),
    true,
    'atmosphere glow alone must enable post-processing',
  );
  assert.equal(
    isPostProcessingEnabled({
      preset: 'custom',
      features: { atmosphere: true },
      parameters: { atmosphereStrength: 0, atmosphereGlowStrength: 0, strength: 1 },
    }),
    false,
    'atmosphere with both fog and glow strength at 0 must not force post-processing on',
  );

  const renderedTargets = [];
  let currentTarget = null;
  const clearColor = new THREE.Color(0x000000);
  let clearAlpha = 1;
  const atmoRenderer = {
    ...rendererProbe,
    samples: 0,
    shadowMap: { enabled: false },
    getRenderTarget: () => currentTarget,
    setRenderTarget: (rt) => { currentTarget = rt; },
    getClearColor: (out) => out.copy(clearColor),
    getClearAlpha: () => clearAlpha,
    setClearColor: (c, a = 1) => { clearColor.set(c); clearAlpha = a; },
    clear: () => {},
    render: (renderScene) => {
      renderedTargets.push({
        isComposite: renderScene === atmoPipeline.compositeScene,
        targetName: currentTarget?.texture?.name ?? null,
      });
    },
  };
  const atmoPipeline = createPostProcessingPipeline({
    camera: new THREE.PerspectiveCamera(),
    height: 128,
    pixelRatio: 1,
    renderer: atmoRenderer,
    samples: 0,
    scene: new THREE.Scene(),
    settings: {
      preset: 'custom',
      features: { atmosphere: true },
      parameters: { atmosphereStrength: 0.55, strength: 1 },
    },
    width: 128,
  });
  assert.equal(atmoPipeline.enabled, true, 'atmosphere-only custom preset must report enabled: true');
  assert.equal(atmoPipeline.stats().depthTargetAllocated, true,
    'atmosphere-only pipeline must allocate the scene depth target');
  assert.equal(atmoPipeline.stats().scenePasses, 2);
  atmoPipeline.render(0.016);
  assert.deepEqual(
    renderedTargets,
    [
      { isComposite: false, targetName: 'PostProcessing.SceneDepthColor' },
      { isComposite: false, targetName: 'PostProcessing.Color' },
      { isComposite: true, targetName: null },
    ],
    'atmosphere-only pipeline must run depth prepass, color pass, and final composite',
  );
  atmoPipeline.dispose();
}

console.log(`post generator verifier passed (${signatures.size} unique results / 10,000 seeds)`);
