// Sun shadow pass for the node backends (WebGPU / forced WebGL2).
//
// The classic pipeline gets scene shadows from three's shadow-map system via
// materials with lights:true; the TSL toon/environment materials never use
// the node lighting system, so nothing would render the sun's shadow map.
// This pass renders the scene from the shadow-casting directional light's
// own shadow camera (the sun rig configures its bounds) into a float color
// target holding linear window depth, then publishes map/matrix through the
// shared uniforms in src/shaders-tsl/chunks/environment-sun-shadow.js, which
// both the environment material (getShadowMask replacement) and the toon
// character (sceneShadowVisibility) sample.
//
// Classic WebGL path: unused — three's own shadow system keeps doing the job.

import * as THREE from 'three';

import {
  applyShadowClipAdjust,
  createPassDepthColorMaterial,
} from '../shaders-tsl/chunks/pass-depth-color.js';
import {
  environmentSunShadow,
  fallbackFarSunShadowTexture,
  fallbackNearSunShadowTexture,
  farSunShadowMapNode,
  sunShadowMapNode,
} from '../shaders-tsl/chunks/environment-sun-shadow.js';

function supportsFloat32Filterable(renderer) {
  if (typeof renderer?.hasFeature === 'function') {
    try {
      return Boolean(renderer.hasFeature('float32-filterable'));
    } catch {
      // Three.js Renderer.hasFeature() throws before await renderer.init().
    }
  }
  if (typeof renderer?.backend?.hasFeature === 'function' && renderer.backend.device?.features) {
    try {
      return Boolean(renderer.backend.hasFeature('float32-filterable'));
    } catch {
      return false;
    }
  }
  return false;
}

function resolveShadowTargetType(renderer, requestedType) {
  const type = requestedType ?? THREE.FloatType;
  if (type === THREE.FloatType) return type;
  // On native WebGPU without `float32-filterable`, Three.js r185 derives
  // `GPUTextureBindingLayout.sampleType` from `texture.type` alone:
  // FloatType -> `unfilterable-float`, HalfFloat/UnsignedByte -> `float`.
  // Keeping native WebGPU shadow maps in FloatType when `float32-filterable`
  // is unavailable prevents a receiver compiled against a HalfFloat/UnsignedByte
  // pass from caching a `float` layout that breaks if a later pass publishes
  // default FloatType maps. WebGL2 (`forceWebGL: true`) and WebGPU devices
  // with `float32-filterable` have no layout split and use `requestedType`.
  const isNativeWebGPU = Boolean(
    renderer?.isWebGPURenderer && renderer.backend?.isWebGLBackend !== true,
  );
  if (!isNativeWebGPU) return type;
  return supportsFloat32Filterable(renderer) ? type : THREE.FloatType;
}

export function createEnvironmentSunShadowPass({
  farCascade = true,
  renderer,
  scene,
  targetType = THREE.FloatType,
  trackCoverage = false,
} = {}) {
  if (!renderer || !scene) {
    throw new Error('createEnvironmentSunShadowPass requires { renderer, scene }.');
  }

  const isNodeBackend = Boolean(renderer.isWebGPURenderer);
  const useFarCascade = Boolean(farCascade);
  const requestedTargetType = targetType ?? THREE.FloatType;
  let shadowTarget = null;
  let farShadowTarget = null;
  let casterCoverageDirty = false;
  let receiverCoverageDirty = false;
  const shadowMatrix = new THREE.Matrix4();
  const farShadowMatrix = new THREE.Matrix4();
  const lastFarRenderedMatrix = new THREE.Matrix4().makeScale(0, 0, 0);
  const nearCoverageMatrix = new THREE.Matrix4();
  const farCoverageMatrix = new THREE.Matrix4();
  const nearCoverageFrustum = new THREE.Frustum();
  const farCoverageFrustum = new THREE.Frustum();
  const farRenderedCoverageFrustum = new THREE.Frustum();
  const coverageSphere = new THREE.Sphere();
  const projectedCoverageCenter = new THREE.Vector3();
  const farShadowCamera = new THREE.OrthographicCamera();
  const farFocus = new THREE.Vector3();
  const farForward = new THREE.Vector3();
  const lightDirection = new THREE.Vector3();
  const depthMaterialCache = new WeakMap();
  const skinnedDepthMaterialCache = new WeakMap();
  // Swapped material (or material ARRAY) per mesh, keyed by the source
  // material identity: handing the renderer a fresh array every frame churns
  // its render-object cache, destroying object uniform buffers that queued
  // submits still reference (WebGPU validation error).
  const meshSwapCache = new WeakMap();
  const materialRestores = [];
  const visibilityRestores = [];
  const nearCasterSnapshots = [];
  const nearReceiverSnapshots = [];
  const farCasterSnapshots = [];
  const farReceiverSnapshots = [];
  let lastPassUsedFarCascade = false;
  // A mesh must render once with its primary material before an offscreen pass
  // substitutes a depth variant. WebGPU otherwise may retire the primary
  // render object's binding buffer while the first submit still references it
  // when an asynchronously loaded character joins an already-running scene.
  const warmedCasterSources = new WeakMap();
  let cachedSunLight = null;
  let renderCount = 0;
  // Real health, not "the object exists". D19-041 shipped a Gate 3 check
  // written as `Boolean(runtime.shadowPass)`, which is true from construction
  // and therefore cannot fail. These are the three things that actually have
  // to be true for a receiver to see a cast shadow.
  let lastCasterCount = 0;
  let lastSkippedNonCasterCount = 0;
  let lastFailure = 'pass has not run';
  let casterDepthSamplePoints = Object.freeze([]);
  let casterCoverage = Object.freeze({
    byDomain: Object.freeze({}),
    coveredTargetIds: Object.freeze([]),
    eligibleTargetIds: Object.freeze([]),
    farTargetIds: Object.freeze([]),
    nearTargetIds: Object.freeze([]),
    uncoveredTargetIds: Object.freeze([]),
  });
  let receiverCoverage = Object.freeze({
    byDomain: Object.freeze({}),
    coveredTargetIds: Object.freeze([]),
    eligibleTargetIds: Object.freeze([]),
    farTargetIds: Object.freeze([]),
    nearTargetIds: Object.freeze([]),
    uncoveredTargetIds: Object.freeze([]),
  });

  function findShadowSun() {
    if (cachedSunLight?.parent && cachedSunLight.visible && cachedSunLight.castShadow) {
      return cachedSunLight;
    }
    cachedSunLight = null;
    scene.traverse((obj) => {
      if (cachedSunLight) return;
      if (obj.isDirectionalLight && obj.visible && obj.castShadow) cachedSunLight = obj;
    });
    return cachedSunLight;
  }

  function styleTargetFor(object) {
    let current = object;
    while (current) {
      const label = current.userData?.toonlab;
      if (label?.targetId && label?.domain) return label;
      current = current.parent;
    }
    return null;
  }

  function snapshotMeshForCoverage(object, bucket) {
    const target = styleTargetFor(object);
    if (!target) return;
    const geometry = object.geometry;
    let hasBounds = false;
    let cx = 0;
    let cy = 0;
    let cz = 0;
    let radius = 0;
    if (geometry) {
      if (!geometry.boundingSphere) geometry.computeBoundingSphere();
      if (geometry.boundingSphere) {
        coverageSphere.copy(geometry.boundingSphere).applyMatrix4(object.matrixWorld);
        hasBounds = true;
        cx = coverageSphere.center.x;
        cy = coverageSphere.center.y;
        cz = coverageSphere.center.z;
        radius = coverageSphere.radius;
      }
    }
    bucket.push({
      cx,
      cy,
      cz,
      domain: target.domain,
      hasBounds,
      id: target.targetId,
      radius,
    });
  }

  function updateCasterCoverage() {
    const eligible = new Set();
    const near = new Set();
    const far = new Set();
    const byDomain = new Map();
    const depthSamplePoints = [];
    for (const entry of nearCasterSnapshots) {
      const { id } = entry;
      let domain = byDomain.get(entry.domain);
      if (!domain) {
        domain = { eligible: new Set(), far: new Set(), near: new Set() };
        byDomain.set(entry.domain, domain);
      }
      eligible.add(id);
      domain.eligible.add(id);
      if (!entry.hasBounds) continue;
      coverageSphere.center.set(entry.cx, entry.cy, entry.cz);
      coverageSphere.radius = entry.radius;
      if (nearCoverageFrustum.intersectsSphere(coverageSphere)) {
        near.add(id);
        domain.near.add(id);
        projectedCoverageCenter.copy(coverageSphere.center).applyMatrix4(shadowMatrix);
        depthSamplePoints.push({
          cascade: 'near',
          targetId: id,
          u: projectedCoverageCenter.x * 0.5 + 0.5,
          v: projectedCoverageCenter.y * 0.5 + 0.5,
        });
      }
    }
    if (lastPassUsedFarCascade) {
      for (const entry of farCasterSnapshots) {
        if (!entry.hasBounds) continue;
        const { id } = entry;
        const domain = byDomain.get(entry.domain);
        if (!domain?.eligible.has(id)) continue;
        coverageSphere.center.set(entry.cx, entry.cy, entry.cz);
        coverageSphere.radius = entry.radius;
        if (farRenderedCoverageFrustum.intersectsSphere(coverageSphere)) {
          far.add(id);
          domain.far.add(id);
          projectedCoverageCenter.copy(coverageSphere.center).applyMatrix4(lastFarRenderedMatrix);
          depthSamplePoints.push({
            cascade: 'far',
            targetId: id,
            u: projectedCoverageCenter.x * 0.5 + 0.5,
            v: projectedCoverageCenter.y * 0.5 + 0.5,
          });
        }
      }
    }
    const covered = new Set([...near, ...far]);
    const sorted = (values) => Object.freeze([...values].sort());
    const domainCoverage = {};
    for (const [domainId, values] of [...byDomain].sort(([left], [right]) => left.localeCompare(right))) {
      const domainCovered = new Set([...values.near, ...values.far]);
      domainCoverage[domainId] = Object.freeze({
        coveredTargetIds: sorted(domainCovered),
        eligibleTargetIds: sorted(values.eligible),
        farTargetIds: sorted(values.far),
        nearTargetIds: sorted(values.near),
        uncoveredTargetIds: sorted([...values.eligible].filter((id) => !domainCovered.has(id))),
      });
    }
    casterCoverage = Object.freeze({
      byDomain: Object.freeze(domainCoverage),
      coveredTargetIds: sorted(covered),
      eligibleTargetIds: sorted(eligible),
      farTargetIds: sorted(far),
      nearTargetIds: sorted(near),
      uncoveredTargetIds: sorted([...eligible].filter((id) => !covered.has(id))),
    });
    casterDepthSamplePoints = Object.freeze(depthSamplePoints.map(Object.freeze));
  }

  function decodeReadbackDepth(pixels, index, textureType) {
    const raw = pixels[index];
    if (textureType === THREE.HalfFloatType || pixels instanceof Uint16Array) {
      return THREE.DataUtils.fromHalfFloat(raw);
    }
    if (textureType === THREE.UnsignedByteType || pixels instanceof Uint8Array || pixels instanceof Uint8ClampedArray) {
      return raw / 255;
    }
    return Number(raw);
  }

  function readbackRowStride(pixels, width, height) {
    const rowElements = width * 4;
    const tightElements = rowElements * height;
    if (height <= 1 || pixels.length <= tightElements) return rowElements;
    // WebGPU copyTextureToBuffer aligns bytesPerRow to 256 bytes and Three.js
    // r185 sizes the readback buffer to `(height - 1) * bytesPerRow + width * bytesPerTexel`
    // (or `height * bytesPerRow` when the last row is also padded).
    const bytesPerElement = pixels.BYTES_PER_ELEMENT || 4;
    const alignedBytesPerRow = Math.ceil((rowElements * bytesPerElement) / 256) * 256;
    const alignedRowElements = alignedBytesPerRow / bytesPerElement;
    if (
      pixels.length === (height - 1) * alignedRowElements + rowElements ||
      pixels.length === height * alignedRowElements
    ) {
      return alignedRowElements;
    }
    if (pixels.length % height === 0) return pixels.length / height;
    return alignedRowElements;
  }

  async function inspectDepthContent({ radius = 6 } = {}) {
    if (!environmentSunShadow.ready.value || typeof renderer.readRenderTargetPixelsAsync !== 'function') {
      return Object.freeze({ ready: false, sampleCount: 0, writtenSampleCount: 0 });
    }
    if (casterCoverageDirty) {
      updateCasterCoverage();
      casterCoverageDirty = false;
    }
    const sampleRadius = Math.max(1, Math.min(Math.trunc(Number(radius)) || 6, 16));
    const samples = [];
    for (const point of casterDepthSamplePoints) {
      const target = point.cascade === 'far' ? farShadowTarget : shadowTarget;
      if (!target) continue;
      const width = sampleRadius * 2 + 1;
      const height = width;
      const x = THREE.MathUtils.clamp(
        Math.round(point.u * (target.width - 1)) - sampleRadius,
        0,
        target.width - width,
      );
      const logicalY = Math.round(point.v * (target.height - 1)) - sampleRadius;
      const yCandidates = new Set([
        THREE.MathUtils.clamp(logicalY, 0, target.height - height),
        THREE.MathUtils.clamp(target.height - height - logicalY, 0, target.height - height),
      ]);
      let minDepth = 1;
      for (const y of yCandidates) {
        const pixels = await renderer.readRenderTargetPixelsAsync(target, x, y, width, height);
        const rowStride = readbackRowStride(pixels, width, height);
        for (let row = 0; row < height; row += 1) {
          const rowOffset = row * rowStride;
          for (let col = 0; col < width; col += 1) {
            const index = rowOffset + col * 4;
            if (index >= pixels.length) break;
            const depth = decodeReadbackDepth(pixels, index, target.texture.type);
            if (Number.isFinite(depth)) minDepth = Math.min(minDepth, depth);
          }
        }
      }
      samples.push(Object.freeze({
        cascade: point.cascade,
        minDepth,
        targetId: point.targetId,
        written: minDepth < 0.999,
      }));
    }
    return Object.freeze({
      ready: true,
      sampleCount: samples.length,
      samples: Object.freeze(samples),
      writtenSampleCount: samples.filter(({ written }) => written).length,
    });
  }

  function updateReceiverCoverage() {
    const eligible = new Set();
    const near = new Set();
    const far = new Set();
    const byDomain = new Map();
    for (const entry of nearReceiverSnapshots) {
      const { id } = entry;
      let domain = byDomain.get(entry.domain);
      if (!domain) {
        domain = { eligible: new Set(), far: new Set(), near: new Set() };
        byDomain.set(entry.domain, domain);
      }
      eligible.add(id);
      domain.eligible.add(id);
      if (!entry.hasBounds) continue;
      coverageSphere.center.set(entry.cx, entry.cy, entry.cz);
      coverageSphere.radius = entry.radius;
      if (nearCoverageFrustum.intersectsSphere(coverageSphere)) {
        near.add(id);
        domain.near.add(id);
      }
    }
    if (lastPassUsedFarCascade) {
      for (const entry of farReceiverSnapshots) {
        if (!entry.hasBounds) continue;
        const { id } = entry;
        const domain = byDomain.get(entry.domain);
        if (!domain?.eligible.has(id)) continue;
        coverageSphere.center.set(entry.cx, entry.cy, entry.cz);
        coverageSphere.radius = entry.radius;
        if (farRenderedCoverageFrustum.intersectsSphere(coverageSphere)) {
          far.add(id);
          domain.far.add(id);
        }
      }
    }
    const covered = new Set([...near, ...far]);
    const sorted = (values) => Object.freeze([...values].sort());
    const domainCoverage = {};
    for (const [domainId, values] of [...byDomain].sort(([left], [right]) => left.localeCompare(right))) {
      const domainCovered = new Set([...values.near, ...values.far]);
      domainCoverage[domainId] = Object.freeze({
        coveredTargetIds: sorted(domainCovered),
        eligibleTargetIds: sorted(values.eligible),
        farTargetIds: sorted(values.far),
        nearTargetIds: sorted(values.near),
        uncoveredTargetIds: sorted([...values.eligible].filter((id) => !domainCovered.has(id))),
      });
    }
    receiverCoverage = Object.freeze({
      byDomain: Object.freeze(domainCoverage),
      coveredTargetIds: sorted(covered),
      eligibleTargetIds: sorted(eligible),
      farTargetIds: sorted(far),
      nearTargetIds: sorted(near),
      uncoveredTargetIds: sorted([...eligible].filter((id) => !covered.has(id))),
    });
  }

  // three's WebGLShadowMap renders shadow depth with flipped culling unless
  // material.shadowSide overrides it (FrontSide casters render their back
  // faces). One-sided planes facing the light — the environments' baked
  // shadow-decal meshes — therefore never occlude in the classic map; the
  // pass must match or those decals black out the sunlit interior.
  const shadowSideFor = {
    [THREE.FrontSide]: THREE.BackSide,
    [THREE.BackSide]: THREE.FrontSide,
    [THREE.DoubleSide]: THREE.DoubleSide,
  };

  function cacheForDepthMaterial(object) {
    if (!object?.isSkinnedMesh) return depthMaterialCache;
    let cache = skinnedDepthMaterialCache.get(object);
    if (!cache) {
      cache = new WeakMap();
      skinnedDepthMaterialCache.set(object, cache);
    }
    return cache;
  }

  function depthMaterialFor(material, object = null) {
    const cache = cacheForDepthMaterial(object);
    let depthMaterial = cache.get(material);
    if (!depthMaterial) {
      if (typeof material?.userData?.createDepthColorVariant === 'function') {
        // Materials with custom vertex displacement (tree foliage cards)
        // provide their own cutout depth variant.
        depthMaterial = material.userData.createDepthColorVariant();
      } else {
        // Toon/environment TSL materials expose their cutout through the
        // same-name uniform surface; classic materials through alphaTest/map.
        const cutoff = material?.uniforms?.aCutoff?.value ??
          material?.uniforms?.alphaCutoff?.value ??
          (material?.alphaTest > 0 ? material.alphaTest : -1);
        const map = material?.uniforms?.base?.value ??
          material?.uniforms?.baseMap?.value ??
          material?.map ?? null;
        depthMaterial = createPassDepthColorMaterial({
          alphaTest: cutoff > 0 ? cutoff : 0,
          map: cutoff > 0 ? map : null,
          side: THREE.DoubleSide,
        });
        depthMaterial.side = material?.shadowSide ?? shadowSideFor[material?.side] ?? THREE.DoubleSide;
      }
      cache.set(material, depthMaterial);
    }
    // three's WebGLShadowMap skips invisible source materials per group
    // (multi-material building meshes carry their opened window panes as a
    // hidden group); keep the depth replacement in step every update.
    depthMaterial.visible = material?.visible !== false;
    return depthMaterial;
  }

  // Static scenes render the shadow map once: r185's render-object
  // revalidation churn (dispose + recreate) intermittently destroys buffers
  // that queued submits still reference, and a pass that stops submitting
  // when nothing changed sidesteps the race entirely. Callers pass
  // `dynamic: true` while animation moves casters.
  let lastRenderSignature = '';

  function renderSignature(sun) {
    return `${sun.uuid}:${sun.matrixWorld.elements.join(',')}:${sun.target?.matrixWorld.elements.join(',')}:${sun.shadow.camera.far}:${scene.children.length}`;
  }

  function update({ camera = null, dynamic = false } = {}) {
    if (!isNodeBackend) return;

    // Note: renderer.shadowMap stays DISABLED on the node backends (the labs
    // gate it) — three's own shadow-map pass would re-render every skinned
    // caster with built-in buffer skinning (the >256-bone UBO overflow) and
    // nothing consumes its maps here. The light's castShadow flag alone
    // drives this pass.
    const sun = findShadowSun();
    if (!sun) {
      environmentSunShadow.ready.value = false;
      environmentSunShadow.farReady.value = false;
      lastCasterCount = 0;
      lastFailure = 'no visible DirectionalLight with castShadow in the scene';
      return;
    }

    let needsPrimaryRenderWarmup = false;
    scene.traverse((obj) => {
      if (!obj.isMesh || !obj.visible || !obj.castShadow) return;
      const source = obj.material;
      if (warmedCasterSources.get(obj) === source) return;
      warmedCasterSources.set(obj, source);
      needsPrimaryRenderWarmup = true;
    });
    if (needsPrimaryRenderWarmup) {
      // The host's normal scene render follows this scheduled pass. Retain any
      // existing map for one frame and include the new caster on the next one.
      lastFailure = 'warming up a newly added caster';
      return;
    }

    let nextRenderSignature = '';
    if (!dynamic) {
      const signature = renderSignature(sun);
      if (signature === lastRenderSignature && environmentSunShadow.ready.value) return;
      nextRenderSignature = signature;
    }

    const resolvedTargetType = resolveShadowTargetType(renderer, requestedTargetType);
    const shadow = sun.shadow;
    const mapSize = Math.max(shadow.mapSize?.x ?? 2048, 1);
    if (!shadowTarget || shadowTarget.width !== mapSize || shadowTarget.texture.type !== resolvedTargetType) {
      shadowTarget?.dispose();
      shadowTarget = new THREE.WebGLRenderTarget(mapSize, mapSize, {
        depthBuffer: true,
        stencilBuffer: false,
      });
      shadowTarget.texture.name = 'EnvironmentSunShadow.Depth';
      shadowTarget.texture.type = resolvedTargetType;
      shadowTarget.texture.minFilter = THREE.NearestFilter;
      shadowTarget.texture.magFilter = THREE.NearestFilter;
      shadowTarget.texture.generateMipmaps = false;
    }
    // Keep both cascade targets at the same dimensions when far cascade is
    // enabled. Compact scenes can pass farCascade: false to cut shadow VRAM
    // in half and avoid the far-cascade render pass.
    const farMapSize = mapSize;
    if (useFarCascade) {
      if (!farShadowTarget || farShadowTarget.width !== farMapSize || farShadowTarget.texture.type !== resolvedTargetType) {
        farShadowTarget?.dispose();
        farShadowTarget = new THREE.WebGLRenderTarget(farMapSize, farMapSize, {
          depthBuffer: true,
          stencilBuffer: false,
        });
        farShadowTarget.texture.name = 'EnvironmentSunShadow.FarDepth';
        farShadowTarget.texture.type = resolvedTargetType;
        farShadowTarget.texture.minFilter = THREE.NearestFilter;
        farShadowTarget.texture.magFilter = THREE.NearestFilter;
        farShadowTarget.texture.generateMipmaps = false;
        environmentSunShadow.farReady.value = false;
      }
    } else if (farShadowTarget) {
      if (farSunShadowMapNode().value === farShadowTarget.texture) {
        farSunShadowMapNode().value = fallbackFarSunShadowTexture();
      }
      farShadowTarget.dispose();
      farShadowTarget = null;
      farCasterSnapshots.length = 0;
      farReceiverSnapshots.length = 0;
      environmentSunShadow.farReady.value = false;
    } else {
      farCasterSnapshots.length = 0;
      farReceiverSnapshots.length = 0;
      environmentSunShadow.farReady.value = false;
    }

    // The sun rig frames the light's orthographic shadow camera bounds, but
    // POSING the camera (position/orientation from light + target) is a
    // side effect of three's own shadow pass — which is disabled on the node
    // backends. updateMatrices() is that pose step as a public API.
    sun.updateMatrixWorld(true);
    sun.target?.updateMatrixWorld(true);
    shadow.updateMatrices(sun);
    const shadowCamera = shadow.camera;
    shadowCamera.coordinateSystem = renderer.coordinateSystem;
    shadowCamera.updateProjectionMatrix();
    shadowCamera.updateMatrixWorld(true);
    nearCoverageMatrix.multiplyMatrices(
      shadowCamera.projectionMatrix,
      shadowCamera.matrixWorldInverse,
    );
    nearCoverageFrustum.setFromProjectionMatrix(
      nearCoverageMatrix,
      renderer.coordinateSystem,
    );
    shadowMatrix.multiplyMatrices(shadowCamera.projectionMatrix, shadowCamera.matrixWorldInverse);
    applyShadowClipAdjust(shadowMatrix, renderer);

    const farExtent = Math.max(Number(shadow.toonLabFarExtent) || 110, 40);
    if (camera?.getWorldDirection) {
      camera.getWorldDirection(farForward);
      farForward.y = 0;
      if (farForward.lengthSq() < 1e-6) farForward.set(0, 0, -1);
      else farForward.normalize();
      farFocus.copy(camera.position).addScaledVector(farForward, farExtent * 0.55);
      farFocus.y = sun.target.position.y;
      // Stabilize the far cascade in world space. Its purpose is broad scene
      // coverage, so moving it for sub-metre follow-camera jitter only burns
      // an extra full-scene depth pass and makes distant shadows shimmer.
      const farFocusSnap = 2;
      farFocus.x = Math.round(farFocus.x / farFocusSnap) * farFocusSnap;
      farFocus.z = Math.round(farFocus.z / farFocusSnap) * farFocusSnap;
    } else {
      farFocus.copy(sun.target.position);
    }
    lightDirection.copy(sun.position).sub(sun.target.position).normalize();
    farShadowCamera.left = -farExtent;
    farShadowCamera.right = farExtent;
    farShadowCamera.top = farExtent;
    farShadowCamera.bottom = -farExtent;
    farShadowCamera.near = 0.1;
    farShadowCamera.far = Math.max(
      Number(shadow.toonLabFarCameraFar) || 300,
      farExtent * 2.5,
    );
    farShadowCamera.position.copy(farFocus).addScaledVector(lightDirection, 100);
    farShadowCamera.up.set(0, 1, 0);
    farShadowCamera.lookAt(farFocus);
    farShadowCamera.coordinateSystem = renderer.coordinateSystem;
    farShadowCamera.updateProjectionMatrix();
    farShadowCamera.updateMatrixWorld(true);
    farCoverageMatrix.multiplyMatrices(
      farShadowCamera.projectionMatrix,
      farShadowCamera.matrixWorldInverse,
    );
    farCoverageFrustum.setFromProjectionMatrix(
      farCoverageMatrix,
      renderer.coordinateSystem,
    );
    farShadowMatrix.multiplyMatrices(
      farShadowCamera.projectionMatrix,
      farShadowCamera.matrixWorldInverse,
    );
    applyShadowClipAdjust(farShadowMatrix, renderer);

    scene.updateMatrixWorld(true);

    // Swap every visible caster to a depth-color material (cutout-aware);
    // hide non-casters and derived hulls/shells for the duration, while
    // snapshotting eligible labeled meshes from this exact pass so lazy
    // coverage getters never credit meshes inserted after the pass.
    const passCasterSnapshots = [];
    const passReceiverSnapshots = [];
    materialRestores.length = 0;
    visibilityRestores.length = 0;

    let previousTarget = null;
    let previousBackground = null;
    let previousClearColor = null;
    let previousClearAlpha = 1;
    let previousShadowAutoUpdate = false;
    let rendererStateMutated = false;
    let casterCount = 0;
    let skippedNonCasterCount = 0;
    let updatedFarCascade = false;

    try {
      scene.traverse((obj) => {
        if (!obj.isMesh || !obj.visible) return;
        if (obj.castShadow) snapshotMeshForCoverage(obj, passCasterSnapshots);
        if (obj.receiveShadow) snapshotMeshForCoverage(obj, passReceiverSnapshots);
        if (!obj.castShadow || obj.userData?.isToonOutline || obj.userData?.isToonFurShell) {
          obj.visible = false;
          visibilityRestores.push(obj);
          return;
        }
        // three's WebGLShadowMap skips materials with visible === false; the
        // environment's window-opening materials rely on that so sunlight can
        // stream through opened windows. Match it before the material swap.
        const sourceMaterials = Array.isArray(obj.material) ? obj.material : [obj.material];
        if (!sourceMaterials.some((mat) => mat && mat.visible !== false)) {
          obj.visible = false;
          visibilityRestores.push(obj);
          return;
        }
        if (obj.isSkinnedMesh) obj.skeleton?.update();
        const customDepthMaterial = obj.customDepthMaterial ?? null;
        let swap = meshSwapCache.get(obj);
        if (!swap || swap.source !== obj.material || swap.customDepthMaterial !== customDepthMaterial) {
          swap = {
            customDepthMaterial,
            source: obj.material,
            swapped: customDepthMaterial ?? (
              Array.isArray(obj.material)
                ? obj.material.map((mat) => depthMaterialFor(mat, obj))
                : depthMaterialFor(obj.material, obj)
            ),
          };
          meshSwapCache.set(obj, swap);
        } else if (!customDepthMaterial && Array.isArray(swap.swapped)) {
          // Keep per-group visibility in step (depthMaterialFor refreshes the
          // single-material case internally).
          for (let i = 0; i < swap.source.length; i += 1) {
            depthMaterialFor(swap.source[i], obj);
          }
        } else if (!customDepthMaterial) {
          depthMaterialFor(swap.source, obj);
        }
        materialRestores.push({ material: obj.material, mesh: obj });
        obj.material = swap.swapped;
      });

      previousTarget = renderer.getRenderTarget();
      previousBackground = scene.background;
      previousClearColor = renderer.getClearColor(new THREE.Color());
      previousClearAlpha = renderer.getClearAlpha();
      // If a lab keeps three's native shadows on alongside this pass (the water
      // playground does, for its MeshToonMaterial ground), rendering our
      // depth-swapped scene must not also trigger three's native shadow-map
      // render of that swapped scene — disable it just for this render.
      previousShadowAutoUpdate = renderer.shadowMap.enabled;
      rendererStateMutated = true;
      renderer.shadowMap.enabled = false;
      scene.background = null;
      const renderDepth = (target, cameraForPass) => {
        renderer.setRenderTarget(target);
        renderer.setClearColor(0xffffff, 1);
        renderer.clear();
        renderer.render(scene, cameraForPass);
      };
      renderDepth(shadowTarget, shadowCamera);
      if (useFarCascade && farShadowTarget) {
        const updateFar = !environmentSunShadow.farReady.value ||
          !farShadowMatrix.equals(lastFarRenderedMatrix);
        if (updateFar) {
          renderDepth(farShadowTarget, farShadowCamera);
          lastFarRenderedMatrix.copy(farShadowMatrix);
          farRenderedCoverageFrustum.copy(farCoverageFrustum);
          environmentSunShadow.farMatrix.value.copy(farShadowMatrix);
          environmentSunShadow.farMapSize.value = farMapSize;
          farSunShadowMapNode().value = farShadowTarget.texture;
          environmentSunShadow.farReady.value = true;
          updatedFarCascade = true;
        }
      }
      casterCount = materialRestores.length;
      skippedNonCasterCount = visibilityRestores.length;
    } finally {
      for (let i = materialRestores.length - 1; i >= 0; i -= 1) {
        const { material, mesh } = materialRestores[i];
        mesh.material = material;
      }
      for (let i = visibilityRestores.length - 1; i >= 0; i -= 1) {
        visibilityRestores[i].visible = true;
      }
      materialRestores.length = 0;
      visibilityRestores.length = 0;
      if (rendererStateMutated) {
        scene.background = previousBackground;
        renderer.shadowMap.enabled = previousShadowAutoUpdate;
        renderer.setClearColor(previousClearColor, previousClearAlpha);
        renderer.setRenderTarget(previousTarget);
      }
    }

    lastRenderSignature = nextRenderSignature;
    nearCasterSnapshots.splice(0, nearCasterSnapshots.length, ...passCasterSnapshots);
    nearReceiverSnapshots.splice(0, nearReceiverSnapshots.length, ...passReceiverSnapshots);
    if (updatedFarCascade) {
      farCasterSnapshots.splice(0, farCasterSnapshots.length, ...passCasterSnapshots);
      farReceiverSnapshots.splice(0, farReceiverSnapshots.length, ...passReceiverSnapshots);
    }
    lastPassUsedFarCascade = Boolean(useFarCascade && farShadowTarget && environmentSunShadow.farReady.value);
    lastCasterCount = casterCount;
    lastSkippedNonCasterCount = skippedNonCasterCount;
    lastFailure = lastCasterCount > 0 ? null : 'no visible castShadow mesh was drawn into the map';

    environmentSunShadow.matrix.value.copy(shadowMatrix);
    environmentSunShadow.mapSize.value = mapSize;
    environmentSunShadow.normalBias.value = Math.max(shadow.normalBias ?? 0, 0);
    environmentSunShadow.radius.value = shadow.radius ?? 1;
    // Native shadow maps keep far more precision than the old packed-depth
    // approximation. Keep the shared node-backend pass in float precision too,
    // otherwise low sunset angles can collapse canopy-vs-grass depth and make
    // nearby tree shadows disappear while taller/farther trees still work.
    environmentSunShadow.bias.value = shadow.bias ?? -0.00004;
    environmentSunShadow.characterDepthBias.value = Math.max(
      shadow.toonLabConstantDepthBias ?? 0.001,
      0,
    );
    sunShadowMapNode().value = shadowTarget.texture;
    environmentSunShadow.ready.value = true;
    renderCount += 1;
    if (trackCoverage) {
      updateCasterCoverage();
      updateReceiverCoverage();
      casterCoverageDirty = false;
      receiverCoverageDirty = false;
    } else {
      casterCoverageDirty = true;
      receiverCoverageDirty = true;
    }
  }

  // The static-scene signature only tracks the sun pose and child count —
  // swapping a subject for another with the same bounds (or retexturing a
  // cutout material) changes the casters without changing the signature.
  function invalidate() {
    lastRenderSignature = '';
    environmentSunShadow.farReady.value = false;
  }

  function dispose() {
    if (shadowTarget && sunShadowMapNode().value === shadowTarget.texture) {
      sunShadowMapNode().value = fallbackNearSunShadowTexture();
    }
    if (farShadowTarget && farSunShadowMapNode().value === farShadowTarget.texture) {
      farSunShadowMapNode().value = fallbackFarSunShadowTexture();
    }
    shadowTarget?.dispose();
    shadowTarget = null;
    farShadowTarget?.dispose();
    farShadowTarget = null;
    nearCasterSnapshots.length = 0;
    nearReceiverSnapshots.length = 0;
    farCasterSnapshots.length = 0;
    farReceiverSnapshots.length = 0;
    lastPassUsedFarCascade = false;
    environmentSunShadow.ready.value = false;
    environmentSunShadow.farReady.value = false;
  }

  return {
    get casterCoverage() {
      if (casterCoverageDirty) {
        updateCasterCoverage();
        casterCoverageDirty = false;
      }
      return casterCoverage;
    },
    get receiverCoverage() {
      if (receiverCoverageDirty) {
        updateReceiverCoverage();
        receiverCoverageDirty = false;
      }
      return receiverCoverage;
    },
    get ready() {
      return environmentSunShadow.ready.value === true;
    },
    /**
     * Whether the pass is actually producing a usable shadow map, and why not
     * when it is not. Hosts gating a review on shadows must read `ok` here
     * rather than testing that the pass object exists (D19-041).
     */
    get health() {
      const ready = environmentSunShadow.ready.value === true;
      const ok = ready && renderCount > 0 && lastCasterCount > 0;
      return Object.freeze({
        backend: isNodeBackend ? 'node' : 'classic-webgl-unused',
        casterCount: lastCasterCount,
        farReady: environmentSunShadow.farReady.value === true,
        hiddenNonCasterCount: lastSkippedNonCasterCount,
        ok,
        ready,
        reason: ok ? null : (lastFailure ?? (ready ? null : 'pass has not published a map')),
        renderCount,
        sunName: cachedSunLight?.name ?? null,
      });
    },
    get renderCount() {
      return renderCount;
    },
    get shadowTexture() {
      return shadowTarget?.texture ?? null;
    },
    // Render targets, for diagnostics that need to read the depth the pass
    // actually wrote (D19-041/D19-062). `inspectDepthContent` only samples
    // labelled style targets; these let a caller probe any world point.
    get nearShadowTarget() {
      return shadowTarget;
    },
    get farShadowTarget() {
      return farShadowTarget;
    },
    get shadowMatrix() {
      return shadowMatrix;
    },
    get farShadowTexture() {
      return farShadowTarget?.texture ?? null;
    },
    dispose,
    inspectDepthContent,
    invalidate,
    update,
  };
}
