import assert from 'node:assert/strict';
import * as THREE from 'three';
import { WebGPURenderer } from 'three/webgpu';

import {
  DEFAULT_POST_PROCESSING_PARAMETERS,
  createGeneratedPostPresetDocument,
  createPostGeneratorRecipe,
  createPostProcessingPipeline,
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

console.log(`post generator verifier passed (${signatures.size} unique results / 10,000 seeds)`);
