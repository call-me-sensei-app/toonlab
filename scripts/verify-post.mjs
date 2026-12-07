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
import { createBloomPrefilterNodeMaterial } from '../src/shaders-tsl/post-composite.js';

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
//    b) Fallback textures for tDepth / tBloom / tLut / tCharacterMask /
//       tCharacterMaskFloat / tDiffuse must have distinct UUIDs so Three.js
//       TSL never aliases bindings on live retuning, and tDepth /
//       tCharacterMaskFloat fallbacks must be FloatType + NearestFilter.
const cu = webgpuNonAaPipeline.compositeMaterial.uniforms;
const uuids = new Set([
  cu.tDiffuse.value.uuid,
  cu.tDepth.value.uuid,
  cu.tBloom.value.uuid,
  cu.tCharacterMask.value.uuid,
  cu.tCharacterMaskFloat.value.uuid,
  cu.tLut.value.uuid,
]);
assert.equal(uuids.size, 6, 'all six composite sampler slots must have unique initial texture UUIDs');
assert.equal(cu.tDepth.value.type, THREE.FloatType, 'fallback tDepth must be FloatType');
assert.equal(cu.tDepth.value.minFilter, THREE.NearestFilter, 'fallback tDepth must use NearestFilter');
assert.equal(cu.tDepth.value.magFilter, THREE.NearestFilter, 'fallback tDepth must use NearestFilter');
//    b2) Linear-filtered UnsignedByte fallback textures so live-enabling
//        pyramid bloom or ToonCharacterMask emits textureSampleLevel with
//        linear filtering identical to starting with them active, while
//        tCharacterMaskFloat stays FloatType + NearestFilter (`unfilterable-float`)
//        so live Float32 render-target masks never break compiled `float` slots.
for (const slot of ['tBloom', 'tCharacterMask', 'tDiffuse', 'tLut']) {
  assert.equal(cu[slot].value.minFilter, THREE.LinearFilter, `fallback ${slot} must use LinearFilter`);
  assert.equal(cu[slot].value.magFilter, THREE.LinearFilter, `fallback ${slot} must use LinearFilter`);
  assert.equal(cu[slot].value.generateMipmaps, false, `fallback ${slot} must disable mipmaps`);
}
for (const slot of ['tBloom', 'tCharacterMask', 'tLut']) {
  assert.equal(cu[slot].value.type, THREE.UnsignedByteType, `fallback ${slot} must be UnsignedByteType`);
}
assert.equal(cu.tCharacterMaskFloat.value.type, THREE.FloatType, 'fallback tCharacterMaskFloat must be FloatType');
assert.equal(cu.tCharacterMaskFloat.value.minFilter, THREE.NearestFilter, 'fallback tCharacterMaskFloat must use NearestFilter');
assert.equal(cu.tCharacterMaskFloat.value.magFilter, THREE.NearestFilter, 'fallback tCharacterMaskFloat must use NearestFilter');
assert.equal(cu.tCharacterMaskFloat.value.generateMipmaps, false, 'fallback tCharacterMaskFloat must disable mipmaps');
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

//    c) FloatType color target reports 16 bytes/pixel + 4 bytes/pixel hardware
//       depth attachment in renderTargetBytesApprox.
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
assert.equal(floatPipeline.stats().renderTargetBytesApprox, 128 * 128 * (16 + 4),
  'FloatType color target must account for 16 B/px color + 4 B/px hardware depth');
floatPipeline.dispose();

//    d) WebGPU MSAA sample reporting & color + hardware depth storage accounting:
//       samples=2 resolves to single-sample (0, 1x color + 1x depth);
//       samples=4 accounts for 4x MSAA + 1x resolve color + 4x hardware depth.
{
  const stubCanvas = { width: 128, height: 128, style: {}, addEventListener() {}, removeEventListener() {} };
  const nativeWebGPURenderer = new WebGPURenderer({ antialias: true, canvas: stubCanvas });
  for (const [requested, expectedSamples, expectedBytes] of [
    [0, 0, 128 * 128 * (8 + 4)],
    [2, 0, 128 * 128 * (8 + 4)],
    [4, 4, 128 * 128 * (8 * 5 + 4 * 4)],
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
      `WebGPU byte estimate for samples=${requested} must include MSAA + resolve color + hardware depth`);
    p.dispose();
  }

  // Enabling depth-consuming features adds SceneDepthColor (RGBA32F color + 4B hardware depth).
  const depthAware = createPostProcessingPipeline({
    camera: new THREE.PerspectiveCamera(),
    height: 128,
    pixelRatio: 1,
    renderer: nativeWebGPURenderer,
    samples: 4,
    scene: new THREE.Scene(),
    settings: {
      features: { depthCue: true, enabled: true, vignette: true },
      parameters: { depthCueStrength: 0.4 },
    },
    width: 128,
  });
  assert.equal(
    depthAware.stats().renderTargetBytesApprox,
    128 * 128 * (8 * 5 + 4 * 4) + 128 * 128 * (16 + 4),
    'allocating SceneDepthColor must include both RGBA32F color and 4 B/px hardware depth',
  );
  depthAware.dispose();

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
  assert.equal(gl2Msaa2.stats().renderTargetBytesApprox, 128 * 128 * (8 * 3 + 4 * 2),
    'WebGL2 2x MSAA accounts for 2x MSAA + 1x resolve color + 2x hardware depth');
  gl2Msaa2.dispose();
}

//    e) Bloom pyramid memory accounting sums actual mip target dimensions (Finding 8):
//       128x128 with 5 pyramid levels allocates 9 RGBA16F depthBuffer:false targets totaling 87,168 bytes.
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
  assert.equal(baseBytes, 128 * 128 * (8 + 4));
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

    // Round 4 Finding 2: Editing a bound Float32 LUT in place + needsUpdate = true
    // must propagate to the converted HalfFloat texture on the very next render()
    // without another setSettings() or setSize() call.
    {
      let boundLutDuringComposite = null;
      let renderTarget = null;
      const liveEditRenderer = createMockWebGPU(false);
      liveEditRenderer.getRenderTarget = () => renderTarget;
      liveEditRenderer.setRenderTarget = (rt) => { renderTarget = rt; };
      liveEditRenderer.clear = () => {};
      liveEditRenderer.render = (renderScene) => {
        if (renderScene === liveEditPipeline.compositeScene) {
          boundLutDuringComposite = liveEditPipeline.compositeMaterial.uniforms.tLut.value;
        }
      };
      const editableData = new Float32Array(lutWidth * lutHeight * 4);
      editableData.fill(0);
      const editableLut = new THREE.DataTexture(editableData, lutWidth, lutHeight, THREE.RGBAFormat, THREE.FloatType);
      editableLut.name = 'EditableFloat32Lut';
      editableLut.minFilter = THREE.LinearFilter;
      editableLut.magFilter = THREE.LinearFilter;
      editableLut.generateMipmaps = false;
      editableLut.needsUpdate = true;
      const liveEditPipeline = createPostProcessingPipeline({
        camera: new THREE.PerspectiveCamera(),
        height: 128,
        pixelRatio: 1,
        renderer: liveEditRenderer,
        scene: new THREE.Scene(),
        settings: {
          features: { colorGrade: true, enabled: true },
          parameters: { lutMap: editableLut, lutStrength: 1.0 },
        },
        width: 128,
      });
      liveEditPipeline.render(0.016);
      const firstHalfLut = boundLutDuringComposite;
      assert.equal(firstHalfLut.type, THREE.HalfFloatType);
      assert.equal(THREE.DataUtils.fromHalfFloat(firstHalfLut.image.data[0]), 0);

      let firstCopyDisposals = 0;
      firstHalfLut.addEventListener('dispose', () => { firstCopyDisposals += 1; });

      // Mutate channel 0 to 0.75 and bump version, then render directly (no setSettings/setSize).
      editableData[0] = 0.75;
      editableLut.needsUpdate = true;
      liveEditPipeline.render(0.016);
      const updatedHalfLut = boundLutDuringComposite;
      assert.notEqual(updatedHalfLut, firstHalfLut,
        'editing a bound Float32 LUT + needsUpdate must refresh HalfFloat copy on render()');
      assert.equal(firstCopyDisposals, 1, 'refreshing HalfFloat LUT on render() must dispose old copy');
      assert.ok(Math.abs(THREE.DataUtils.fromHalfFloat(updatedHalfLut.image.data[0]) - 0.75) < 1e-3,
        'refreshed HalfFloat copy must reflect edited value 0.75 on the next render()');

      // Subsequent unchanged render() reuses the refreshed texture with zero disposals.
      let updatedCopyDisposals = 0;
      updatedHalfLut.addEventListener('dispose', () => { updatedCopyDisposals += 1; });
      liveEditPipeline.render(0.016);
      assert.equal(boundLutDuringComposite, updatedHalfLut);
      assert.equal(updatedCopyDisposals, 0);
      liveEditPipeline.dispose();
      editableLut.dispose();
    }

    // Round 4 Finding 3: Cold-compiling with a valid GPU-generated Float32
    // render-target LUT (no CPU image.data) on native WebGPU without
    // float32-filterable must preserve an active unfilterable-float binding
    // with size 4 and strength 1 instead of silently disabling the LUT.
    {
      const gpuLutRt = new THREE.WebGLRenderTarget(16, 4, {
        depthBuffer: false,
        stencilBuffer: false,
        type: THREE.FloatType,
      });
      gpuLutRt.texture.name = 'GpuGeneratedFloat32Lut';
      gpuLutRt.texture.minFilter = THREE.LinearFilter;
      gpuLutRt.texture.magFilter = THREE.LinearFilter;
      gpuLutRt.texture.generateMipmaps = false;

      const coldGpuLutPipeline = createPostProcessingPipeline({
        camera: new THREE.PerspectiveCamera(),
        height: 128,
        pixelRatio: 1,
        renderer: noF32Renderer,
        scene: new THREE.Scene(),
        settings: {
          features: { colorGrade: true, enabled: true },
          parameters: { lutMap: gpuLutRt.texture, lutStrength: 1.0 },
        },
        width: 128,
      });
      assert.equal(coldGpuLutPipeline.compositeMaterial.uniforms.tLut.value, gpuLutRt.texture,
        'cold compile must retain GPU-generated Float32 RT LUT directly');
      assert.equal(coldGpuLutPipeline.compositeMaterial.uniforms.lutSize.value, 4);
      assert.equal(coldGpuLutPipeline.compositeMaterial.uniforms.lutStrength.value, 1.0);

      const coldCompile = compileComposite(noF32Renderer, coldGpuLutPipeline.compositeMaterial);
      const coldLutBinding = coldCompile.sampled.find(
        (s) => s.binding.texture.name === 'GpuGeneratedFloat32Lut',
      );
      assert.ok(coldLutBinding, 'cold compile must bind the GPU-generated Float32 RT LUT');
      assert.equal(coldLutBinding.sampleType, 'unfilterable-float',
        'GPU-generated Float32 RT LUT must compile with compatible unfilterable-float layout');
      assert.equal(layoutCompatible(coldLutBinding.sampleType, gpuLutRt.texture.type, false), true);
      assert.deepEqual(coldGpuLutPipeline.compositeMaterial.userData.lutBindingState, {
        compiled: true,
        sampleType: 'unfilterable-float',
      });
      coldGpuLutPipeline.dispose();
      gpuLutRt.dispose();
    }

    // Round 4 Finding 4 + Final Polish Findings 1 & 2:
    //  - Default mask slot (`tCharacterMask`) stays filterable UnsignedByte + LinearFilter
    //    so warm-enabling a linear byte mask preserves `textureSampleLevel` linear edge
    //    filtering in both composite and pyramid bloom prefilter (Finding 2).
    //  - Clearing a byte mask set before first compile (`setCharacterMask(null)`) restores
    //    the compatible UnsignedByte fallback instead of FloatType (Finding 1).
    //  - Live or cold Float32 render-target masks route to `tCharacterMaskFloat`
    //    (`unfilterable-float`) without breaking compiled `float` bindings (R4 Finding 4).
    {
      const assertAllBindingsCompatible = (sampled, f32Filterable, label) => {
        for (const s of sampled) {
          s.binding.update();
          assert.equal(
            layoutCompatible(s.sampleType, s.binding.texture.type, f32Filterable),
            true,
            `${label}: slot ${s.binding.texture.name} (${s.sampleType}) must stay compatible with type=${s.binding.texture.type}`,
          );
        }
      };

      const float32MaskRt = new THREE.WebGLRenderTarget(128, 128, {
        depthBuffer: false,
        stencilBuffer: false,
        type: THREE.FloatType,
      });
      float32MaskRt.texture.name = 'CustomFloat32CharacterMask';

      const byteMaskRt = new THREE.WebGLRenderTarget(128, 128, {
        depthBuffer: false,
        stencilBuffer: false,
        magFilter: THREE.LinearFilter,
        minFilter: THREE.LinearFilter,
        type: THREE.UnsignedByteType,
      });
      byteMaskRt.texture.generateMipmaps = false;
      byteMaskRt.texture.name = 'ToonCharacterMask';

      const createCaptureRenderer = () => {
        let rt = null;
        let capturedPrefilter = null;
        const r = createMockWebGPU(false);
        r.getRenderTarget = () => rt;
        r.setRenderTarget = (next) => { rt = next; };
        r.clear = () => {};
        r.render = (renderScene) => {
          const mesh = renderScene.children?.[0];
          if (mesh?.material?.name === 'PostProcessing.BloomPrefilterNode') {
            capturedPrefilter = mesh.material;
          }
        };
        return { getPrefilter: () => capturedPrefilter, renderer: r };
      };

      // (a) Warmup with default mask -> live Float32 RT mask -> live linear byte mask -> null
      const warmCapture = createCaptureRenderer();
      const maskPipeline = createPostProcessingPipeline({
        camera: new THREE.PerspectiveCamera(),
        height: 128,
        pixelRatio: 1,
        renderer: warmCapture.renderer,
        scene: new THREE.Scene(),
        settings: {
          features: { bloom: true, enabled: true },
          parameters: { bloomMode: 'pyramid', bloomStrength: 0.35 },
        },
        width: 128,
      });
      maskPipeline.render(0.016);
      const warmPrefilterMat = warmCapture.getPrefilter();
      assert.ok(warmPrefilterMat, 'pyramid bloom render must expose the real prefilter material');

      const compiledMaskComposite = compileComposite(warmCapture.renderer, maskPipeline.compositeMaterial);
      const compositeFilterSlot = compiledMaskComposite.sampled.find(
        (s) => s.binding.texture.name === 'PostProcessing.Fallback.characterMask',
      );
      const compositeFloatSlot = compiledMaskComposite.sampled.find(
        (s) => s.binding.texture.name === 'PostProcessing.FallbackCharacterMaskFloat.characterMaskFloat',
      );
      assert.ok(compositeFilterSlot, 'composite must bind filterable default character mask slot');
      assert.ok(compositeFloatSlot, 'composite must bind unfilterable float character mask slot');
      assert.equal(compositeFilterSlot.sampleType, 'float',
        'composite default tCharacterMask must compile with filterable float layout');
      assert.equal(compositeFloatSlot.sampleType, 'unfilterable-float',
        'composite tCharacterMaskFloat must compile with unfilterable-float layout');
      assert.ok(
        compiledMaskComposite.fragmentShader.includes(
          `textureSampleLevel( ${compositeFilterSlot.binding.name}, ${compositeFilterSlot.binding.name}_sampler`,
        ),
        'composite tCharacterMask must emit linear textureSampleLevel',
      );

      const compiledWarmPrefilter = compileComposite(warmCapture.renderer, warmPrefilterMat);
      const prefilterFilterSlot = compiledWarmPrefilter.sampled.find(
        (s) => s.binding.texture.name === 'PostProcessing.Fallback.prefilterCharacterMask',
      );
      const prefilterFloatSlot = compiledWarmPrefilter.sampled.find(
        (s) => s.binding.texture.name === 'PostProcessing.FallbackCharacterMaskFloat.prefilterCharacterMaskFloat',
      );
      assert.ok(prefilterFilterSlot, 'prefilter must bind filterable default character mask slot');
      assert.ok(prefilterFloatSlot, 'prefilter must bind unfilterable float character mask slot');
      assert.equal(prefilterFilterSlot.sampleType, 'float');
      assert.equal(prefilterFloatSlot.sampleType, 'unfilterable-float');
      assert.ok(
        compiledWarmPrefilter.fragmentShader.includes(
          `textureSampleLevel( ${prefilterFilterSlot.binding.name}, ${prefilterFilterSlot.binding.name}_sampler`,
        ),
        'warm prefilter tCharacterMask must emit linear textureSampleLevel (Finding 2)',
      );
      assert.equal(
        compiledWarmPrefilter.fragmentShader.includes(`textureLoad( ${prefilterFilterSlot.binding.name},`),
        false,
        'warm prefilter tCharacterMask must not fall back to nearest textureLoad (Finding 2)',
      );

      // Enable Float32 RT mask live after warmup (R4 Finding 4)
      maskPipeline.setCharacterMask(float32MaskRt.texture);
      maskPipeline.render(0.016);
      assert.equal(maskPipeline.compositeMaterial.uniforms.useCharacterMask.value, 1);
      assert.equal(maskPipeline.compositeMaterial.uniforms.useCharacterMaskFloat.value, 1);
      assert.equal(warmPrefilterMat.uniforms.useCharacterMask.value, 1);
      assert.equal(warmPrefilterMat.uniforms.useCharacterMaskFloat.value, 1);
      assertAllBindingsCompatible(compiledMaskComposite.sampled, false, 'warm composite + Float32 mask');
      assertAllBindingsCompatible(compiledWarmPrefilter.sampled, false, 'warm prefilter + Float32 mask');
      assert.equal(compositeFloatSlot.binding.texture, float32MaskRt.texture);
      assert.equal(prefilterFloatSlot.binding.texture, float32MaskRt.texture);
      assert.equal(compositeFilterSlot.binding.texture.type, THREE.UnsignedByteType);
      assert.equal(prefilterFilterSlot.binding.texture.type, THREE.UnsignedByteType);

      // Enable linear UnsignedByte mask live after warmup (Finding 2)
      maskPipeline.setCharacterMask(byteMaskRt.texture);
      maskPipeline.render(0.016);
      assert.equal(maskPipeline.compositeMaterial.uniforms.useCharacterMask.value, 1);
      assert.equal(maskPipeline.compositeMaterial.uniforms.useCharacterMaskFloat.value, 0);
      assert.equal(warmPrefilterMat.uniforms.useCharacterMask.value, 1);
      assert.equal(warmPrefilterMat.uniforms.useCharacterMaskFloat.value, 0);
      assertAllBindingsCompatible(compiledMaskComposite.sampled, false, 'warm composite + byte mask');
      assertAllBindingsCompatible(compiledWarmPrefilter.sampled, false, 'warm prefilter + byte mask');
      assert.equal(compositeFilterSlot.binding.texture, byteMaskRt.texture);
      assert.equal(prefilterFilterSlot.binding.texture, byteMaskRt.texture);

      // Compare warm-compiled prefilter lookup against a fresh cold compile with byteMaskRt bound
      const coldByteCapture = createCaptureRenderer();
      const coldBytePipeline = createPostProcessingPipeline({
        camera: new THREE.PerspectiveCamera(),
        height: 128,
        pixelRatio: 1,
        renderer: coldByteCapture.renderer,
        scene: new THREE.Scene(),
        settings: {
          features: { bloom: true, enabled: true },
          parameters: { bloomMode: 'pyramid', bloomStrength: 0.35 },
        },
        width: 128,
      });
      // (b) Final Polish Finding 1: Bind linear byte mask BEFORE first compile,
      //     compile both composite and prefilter, then clear with setCharacterMask(null).
      coldBytePipeline.setCharacterMask(byteMaskRt.texture);
      coldBytePipeline.render(0.016);
      const coldPrefilterMat = coldByteCapture.getPrefilter();
      assert.ok(coldPrefilterMat);
      const compiledColdComposite = compileComposite(coldByteCapture.renderer, coldBytePipeline.compositeMaterial);
      const compiledColdPrefilter = compileComposite(coldByteCapture.renderer, coldPrefilterMat);
      const coldCompositeMaskSlot = compiledColdComposite.sampled.find(
        (s) => s.binding.texture === byteMaskRt.texture,
      );
      const coldPrefilterMaskSlot = compiledColdPrefilter.sampled.find(
        (s) => s.binding.texture === byteMaskRt.texture,
      );
      assert.ok(coldCompositeMaskSlot, 'cold composite compile must bind ToonCharacterMask');
      assert.ok(coldPrefilterMaskSlot, 'cold prefilter compile must bind ToonCharacterMask');
      assert.equal(coldCompositeMaskSlot.sampleType, 'float');
      assert.equal(coldPrefilterMaskSlot.sampleType, 'float');
      assert.ok(
        compiledColdPrefilter.fragmentShader.includes(
          `textureSampleLevel( ${coldPrefilterMaskSlot.binding.name}, ${coldPrefilterMaskSlot.binding.name}_sampler`,
        ),
        'cold prefilter compile must emit textureSampleLevel matching warm compile',
      );

      // Clearing the byte mask after cold compile must stay compatible with the `float` slot (Finding 1)
      coldBytePipeline.setCharacterMask(null);
      coldBytePipeline.render(0.016);
      assert.equal(coldBytePipeline.compositeMaterial.uniforms.useCharacterMask.value, 0);
      assert.equal(coldBytePipeline.compositeMaterial.uniforms.useCharacterMaskFloat.value, 0);
      assert.equal(coldPrefilterMat.uniforms.useCharacterMask.value, 0);
      assert.equal(coldPrefilterMat.uniforms.useCharacterMaskFloat.value, 0);
      assertAllBindingsCompatible(compiledColdComposite.sampled, false, 'cold byte composite after setCharacterMask(null)');
      assertAllBindingsCompatible(compiledColdPrefilter.sampled, false, 'cold byte prefilter after setCharacterMask(null)');
      assert.equal(coldCompositeMaskSlot.binding.texture.type, THREE.UnsignedByteType,
        'clearing a byte mask must bind a filterable UnsignedByte fallback, never FloatType');
      assert.equal(coldPrefilterMaskSlot.binding.texture.type, THREE.UnsignedByteType,
        'clearing a byte mask on prefilter must bind a filterable UnsignedByte fallback');

      // Also verify clearing warm pipeline with setCharacterMask(null) stays compatible
      maskPipeline.setCharacterMask(null);
      maskPipeline.render(0.016);
      assertAllBindingsCompatible(compiledMaskComposite.sampled, false, 'warm composite after setCharacterMask(null)');
      assertAllBindingsCompatible(compiledWarmPrefilter.sampled, false, 'warm prefilter after setCharacterMask(null)');

      // (c) Cold Float32 RT mask before compile -> switch to linear byte mask -> clear null
      const coldFloatCapture = createCaptureRenderer();
      const coldFloatPipeline = createPostProcessingPipeline({
        camera: new THREE.PerspectiveCamera(),
        height: 128,
        pixelRatio: 1,
        renderer: coldFloatCapture.renderer,
        scene: new THREE.Scene(),
        settings: {
          features: { bloom: true, enabled: true },
          parameters: { bloomMode: 'pyramid', bloomStrength: 0.35 },
        },
        width: 128,
      });
      coldFloatPipeline.setCharacterMask(float32MaskRt.texture);
      coldFloatPipeline.render(0.016);
      const compiledColdFloatComposite = compileComposite(
        coldFloatCapture.renderer,
        coldFloatPipeline.compositeMaterial,
      );
      const coldFloatFilterSlot = compiledColdFloatComposite.sampled.find(
        (s) => s.binding.texture.name === 'PostProcessing.Fallback.characterMask',
      );
      const coldFloatSlot = compiledColdFloatComposite.sampled.find(
        (s) => s.binding.texture === float32MaskRt.texture,
      );
      assert.equal(coldFloatFilterSlot?.sampleType, 'float');
      assert.equal(coldFloatSlot?.sampleType, 'unfilterable-float');
      coldFloatPipeline.setCharacterMask(byteMaskRt.texture);
      assertAllBindingsCompatible(compiledColdFloatComposite.sampled, false, 'cold Float32 -> byte mask');
      assert.equal(coldFloatFilterSlot.binding.texture, byteMaskRt.texture);
      coldFloatPipeline.setCharacterMask(null);
      assertAllBindingsCompatible(compiledColdFloatComposite.sampled, false, 'cold Float32 -> null');

      // Standalone createBloomPrefilterNodeMaterial exposes both distinct fallback slots.
      const standalonePrefilter = createBloomPrefilterNodeMaterial();
      assert.equal(standalonePrefilter.uniforms.tCharacterMask.value.type, THREE.UnsignedByteType);
      assert.equal(standalonePrefilter.uniforms.tCharacterMask.value.minFilter, THREE.LinearFilter);
      assert.equal(standalonePrefilter.uniforms.tCharacterMaskFloat.value.type, THREE.FloatType);
      assert.equal(standalonePrefilter.uniforms.tCharacterMaskFloat.value.minFilter, THREE.NearestFilter);
      standalonePrefilter.dispose();

      coldFloatPipeline.dispose();
      coldBytePipeline.dispose();
      maskPipeline.dispose();
      float32MaskRt.dispose();
      byteMaskRt.dispose();
    }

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

// 5) Round-4 audit regressions (Findings 9 & 10):
//    a) Finding 9 (P2): Native WebGPU [0,1] vs WebGL [-1,1] clip depth in
//       atmosphere and motion-blur world-position reconstruction.
{
  const prevGPUShaderStage = globalThis.GPUShaderStage;
  globalThis.GPUShaderStage = globalThis.GPUShaderStage ?? { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
  try {
    const stubCanvas = { width: 128, height: 128, style: {}, addEventListener() {}, removeEventListener() {} };

    const buildCompositeShader = (forceWebGL) => {
      const r = new WebGPURenderer({ antialias: false, canvas: stubCanvas, forceWebGL });
      if (!forceWebGL) {
        r.backend.device = {
          features: new Set(),
          limits: {
            maxUniformBufferBindingSize: 65536,
            maxStorageBufferBindingSize: 134217728,
            maxSampledTexturesPerShaderStage: 16,
            maxSamplersPerShaderStage: 16,
          },
          createBindGroupLayout: (desc) => ({ entries: desc.entries }),
        };
        r.backend.hasFeature = () => false;
        r.hasFeature = () => false;
        r.hasCompatibility = () => false;
      }
      const p = createPostProcessingPipeline({
        camera: new THREE.PerspectiveCamera(50, 16 / 9, 0.1, 200),
        height: 128,
        pixelRatio: 1,
        renderer: r,
        samples: 0,
        scene: new THREE.Scene(),
        settings: {
          features: { atmosphere: true, enabled: true, motionBlur: true },
          parameters: { atmosphereStrength: 0.55, motionBlurStrength: 0.55 },
        },
        width: 128,
      });
      const mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), p.compositeMaterial);
      const builder = r.backend.createNodeBuilder(mesh, r);
      builder.scene = new THREE.Scene();
      builder.camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
      builder.material = p.compositeMaterial;
      builder.build();
      const shader = builder.fragmentShader;
      p.dispose();
      return { coordinateSystem: r.coordinateSystem, shader };
    };

    const webgpuBuild = buildCompositeShader(false);
    const webglBuild = buildCompositeShader(true);
    assert.equal(webgpuBuild.coordinateSystem, THREE.WebGPUCoordinateSystem);
    assert.equal(webglBuild.coordinateSystem, THREE.WebGLCoordinateSystem);

    // WebGPU WGSL must pass [0,1] depth directly into clip z (no 2*depth-1 remap)
    // in both motion blur and atmosphere, whereas WebGL GLSL MUST remap to [-1,1].
    const wgslDirectDepthMatches = webgpuBuild.shader.match(
      /vec4<f32>\(\s*\(\s*\(\s*nodeVarying\d+\s*\*\s*vec2<f32>\(\s*2\.0\s*\)\s*\)\s*-\s*vec2<f32>\(\s*1\.0\s*\)\s*\),\s*nodeVar\d+\.x,\s*1\.0\s*\)/g,
    ) ?? [];
    assert.equal(wgslDirectDepthMatches.length, 2,
      `native WebGPU composite shader must pass [0,1] depth directly in both motion blur and atmosphere (found ${wgslDirectDepthMatches.length})`);
    const wgslRemapMatches = webgpuBuild.shader.match(/\(\s*nodeVar\d+\.x\s*\*\s*2\.0\s*\)\s*-\s*1\.0/g) ?? [];
    assert.equal(wgslRemapMatches.length, 0,
      'native WebGPU composite shader must not apply 2*depth-1 remap to prepass depth');
    const glslRemapMatches = webglBuild.shader.match(/\(\s*\(\s*nodeVar\d+\.x\s*\*\s*2\.0\s*\)\s*-\s*1\.0\s*\)/g) ?? [];
    assert.ok(glslRemapMatches.length >= 2,
      `WebGL composite shader must remap depth to [-1,1] in both motion blur and atmosphere (found ${glslRemapMatches.length})`);

    // Mathematical round-trip of (0, 15, -20) from camera at (0, 10, 0), near=0.1, far=200
    // using pass-depth-color.js's exact viewZToPerspectiveDepth formula and each backend's
    // real Three.js projection matrix + shader clip-depth convention.
    const worldTarget = new THREE.Vector3(0, 15, -20);
    for (const coordSys of [THREE.WebGPUCoordinateSystem, THREE.WebGLCoordinateSystem]) {
      const cam = new THREE.PerspectiveCamera(50, 16 / 9, 0.1, 200);
      cam.position.set(0, 10, 0);
      cam.lookAt(0, 10, -1);
      cam.coordinateSystem = coordSys;
      cam.updateProjectionMatrix();
      cam.updateMatrixWorld(true);

      const viewPoint = worldTarget.clone().applyMatrix4(cam.matrixWorldInverse);
      // Exact viewZToPerspectiveDepth from pass-depth-color.js:
      const prepassDepth01 = ((cam.near + viewPoint.z) * cam.far) / ((cam.far - cam.near) * viewPoint.z);
      assert.ok(Math.abs(prepassDepth01 - 0.99549775) < 1e-6);

      const viewProj = new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
      const invViewProj = viewProj.clone().invert();
      const clip = new THREE.Vector4(worldTarget.x, worldTarget.y, worldTarget.z, 1).applyMatrix4(viewProj);
      const sampleUvX = (clip.x / clip.w) * 0.5 + 0.5;
      const sampleUvY = (clip.y / clip.w) * 0.5 + 0.5;

      const clipZ = coordSys === THREE.WebGPUCoordinateSystem
        ? prepassDepth01
        : prepassDepth01 * 2.0 - 1.0;
      const reconstructed = new THREE.Vector4(
        sampleUvX * 2.0 - 1.0,
        sampleUvY * 2.0 - 1.0,
        clipZ,
        1.0,
      ).applyMatrix4(invViewProj);
      reconstructed.divideScalar(reconstructed.w);
      const err = new THREE.Vector3(reconstructed.x, reconstructed.y, reconstructed.z).distanceTo(worldTarget);
      assert.ok(
        err < 1e-4,
        `round-trip world reconstruction error for coordSys=${coordSys} must be < 1e-4, got ${err}`,
      );
    }
  } finally {
    if (prevGPUShaderStage === undefined) delete globalThis.GPUShaderStage;
    else globalThis.GPUShaderStage = prevGPUShaderStage;
  }
}

//    b) Finding 10 (P2): A failed final composite draw must NOT advance
//       motion-blur history (`previousViewProjection`).
{
  const cam = new THREE.PerspectiveCamera(50, 16 / 9, 0.1, 200);
  const setPose = (x) => {
    cam.position.set(x, 0, 10);
    cam.lookAt(x, 0, 0);
    cam.updateProjectionMatrix();
    cam.updateMatrixWorld(true);
    return new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
  };

  let currentTarget = null;
  let shouldThrowComposite = false;
  const capturedPrevMatrices = [];
  const clearColor = new THREE.Color(0x000000);
  let clearAlpha = 1;
  const mbRenderer = {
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
      if (renderScene === mbPipeline.compositeScene) {
        capturedPrevMatrices.push(
          mbPipeline.compositeMaterial.uniforms.motionBlurPreviousViewProjection.value.clone(),
        );
        if (shouldThrowComposite) throw new Error('injected composite failure');
      }
    },
  };
  const mbPipeline = createPostProcessingPipeline({
    camera: cam,
    height: 128,
    pixelRatio: 1,
    renderer: mbRenderer,
    samples: 0,
    scene: new THREE.Scene(),
    settings: {
      features: { enabled: true, motionBlur: true },
      parameters: { motionBlurStrength: 0.6 },
    },
    width: 128,
  });

  // Frame 1: Pose A succeeds
  const poseA = setPose(0);
  mbPipeline.render(0.016);
  assert.equal(capturedPrevMatrices[0].equals(poseA), true);

  // Frame 2: Pose B throws inside final composite draw
  const poseB = setPose(8);
  shouldThrowComposite = true;
  assert.throws(() => mbPipeline.render(0.016), /injected composite failure/);
  assert.equal(capturedPrevMatrices[1].equals(poseA), true,
    'failed attempt at Pose B must see Pose A as previousViewProjection');

  // Retry Pose B: MUST still see Pose A (NOT B) as previousViewProjection!
  shouldThrowComposite = false;
  mbPipeline.render(0.016);
  assert.equal(capturedPrevMatrices[2].equals(poseA), true,
    'retry after failed composite must still see Pose A as previousViewProjection');

  // Frame 3: Pose C now sees Pose B (committed after retry succeeded)
  setPose(16);
  mbPipeline.render(0.016);
  assert.equal(capturedPrevMatrices[3].equals(poseB), true,
    'frame after successful Pose B composite must see Pose B as previousViewProjection');
  mbPipeline.dispose();
}

console.log(`post generator verifier passed (${signatures.size} unique results / 10,000 seeds)`);
