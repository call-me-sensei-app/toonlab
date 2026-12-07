import assert from 'node:assert/strict';
import * as THREE from 'three';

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

console.log(`post generator verifier passed (${signatures.size} unique results / 10,000 seeds)`);
