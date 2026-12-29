import { Box, Grid3x3, LoaderCircle, Pause, Play, RefreshCw, RotateCcw, SunMedium } from "lucide-react";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import type * as THREE from "three";
import { prefersReducedMotion } from "../motion";

interface Model3DViewerProps {
  itemId: string;
  ext: string;
  sizeBytes?: number;
  src: string;
}

type BackgroundPreset = "studio" | "neutral" | "light";

const MAX_MODEL_BYTES = 150 * 1024 * 1024; // 150 MiB safety cap

const BG_PRESETS: Record<BackgroundPreset, { label: string; css: string; hex: number; gridPrimary: number; gridSecondary: number }> = {
  studio: { label: "暗色棚拍", css: "radial-gradient(circle at 50% 35%, #23262f 0%, #101217 100%)", hex: 0x14171f, gridPrimary: 0x3b4252, gridSecondary: 0x232834 },
  neutral: { label: "中性灰", css: "radial-gradient(circle at 50% 35%, #4b505a 0%, #2f333a 100%)", hex: 0x3c4048, gridPrimary: 0x626875, gridSecondary: 0x484d58 },
  light: { label: "浅色棚拍", css: "radial-gradient(circle at 50% 35%, #f5f6f8 0%, #dcdfe6 100%)", hex: 0xe6e8ee, gridPrimary: 0xb0b7c3, gridSecondary: 0xd0d5df },
};

interface ModelStats {
  meshes: number;
  triangles: number;
  animations: string[];
}

function disposeTextureValue(value: unknown, closedBitmaps: Set<ImageBitmap>): void {
  if (!value || typeof value !== "object" || !("isTexture" in value)) return;
  const tex = value as THREE.Texture;
  const img = tex.image as unknown;
  if (typeof ImageBitmap !== "undefined" && img instanceof ImageBitmap && !closedBitmaps.has(img)) {
    closedBitmaps.add(img);
    img.close();
  }
  if (typeof tex.dispose === "function") tex.dispose();
}

function disposeMaterials(material: THREE.Material | THREE.Material[] | null | undefined, closedBitmaps = new Set<ImageBitmap>()): void {
  if (!material) return;
  const list = Array.isArray(material) ? material : [material];
  for (const mat of list) {
    for (const value of Object.values(mat)) {
      disposeTextureValue(value, closedBitmaps);
    }
    const uniforms = (mat as THREE.ShaderMaterial).uniforms;
    if (uniforms && typeof uniforms === "object") {
      for (const uniform of Object.values(uniforms)) {
        if (uniform && typeof uniform === "object" && "value" in uniform) {
          disposeTextureValue(uniform.value, closedBitmaps);
        }
      }
    }
    mat.dispose();
  }
}

function disposeGridHelper(grid: THREE.GridHelper | null): void {
  if (!grid) return;
  grid.geometry.dispose();
  disposeMaterials(grid.material);
}

function disposeObject3D(root: THREE.Object3D): void {
  const disposedGeometries = new Set<THREE.BufferGeometry>();
  const disposedMaterials = new Set<THREE.Material>();
  const closedBitmaps = new Set<ImageBitmap>();
  const disposedSkeletons = new Set<THREE.Skeleton>();
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (mesh.geometry && !disposedGeometries.has(mesh.geometry)) {
      disposedGeometries.add(mesh.geometry);
      mesh.geometry.dispose();
    }
    const skinned = obj as THREE.SkinnedMesh;
    if (skinned.isSkinnedMesh && skinned.skeleton && !disposedSkeletons.has(skinned.skeleton)) {
      disposedSkeletons.add(skinned.skeleton);
      skinned.skeleton.dispose();
    }
    const materials = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : [];
    for (const mat of materials) {
      if (disposedMaterials.has(mat)) continue;
      disposedMaterials.add(mat);
      disposeMaterials(mat, closedBitmaps);
    }
  });
}

function collectStats(root: THREE.Object3D, clips: THREE.AnimationClip[]): ModelStats {
  let meshes = 0;
  let triangles = 0;
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (mesh.isMesh && mesh.geometry) {
      meshes += 1;
      const geo = mesh.geometry;
      if (geo.index) {
        triangles += Math.floor(geo.index.count / 3);
      } else if (geo.attributes.position) {
        triangles += Math.floor(geo.attributes.position.count / 3);
      }
    }
  });
  return {
    meshes,
    triangles,
    animations: clips.map((clip, i) => clip.name || `动画 ${i + 1}`),
  };
}

export const Model3DViewer = memo(function Model3DViewer({ itemId, ext, sizeBytes = 0, src }: Model3DViewerProps) {
  const mountRef = useRef<HTMLDivElement>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [wireframe, setWireframe] = useState(false);
  const [showGrid, setShowGrid] = useState(true);
  const [autoRotate, setAutoRotate] = useState(false);
  const [bgPreset, setBgPreset] = useState<BackgroundPreset>("studio");
  const [stats, setStats] = useState<ModelStats | null>(null);
  const [animPlaying, setAnimPlaying] = useState(() => !prefersReducedMotion());
  const [activeClipIndex, setActiveClipIndex] = useState(0);

  // Latest toolbar options ref so newly loaded models inherit current UI state without drift
  const optionsRef = useRef({ wireframe, showGrid, autoRotate, bgPreset });
  optionsRef.current = { wireframe, showGrid, autoRotate, bgPreset };

  const sceneControlRef = useRef<{
    resetView: () => void;
    setWireframe: (enabled: boolean) => void;
    setGridVisible: (visible: boolean) => void;
    setAutoRotate: (enabled: boolean) => void;
    setBgPreset: (preset: BackgroundPreset) => void;
    setAnimation: (index: number, playing: boolean) => void;
  } | null>(null);

  useEffect(() => {
    const container = mountRef.current;
    if (!container) return;

    const controller = new AbortController();
    let disposed = false;
    let rafId = 0;
    let renderer: THREE.WebGLRenderer | null = null;
    let controls: {
      dispose: () => void;
      update: () => boolean | void;
      addEventListener?: (type: "change" | "start", listener: () => void) => void;
      removeEventListener?: (type: "change" | "start", listener: () => void) => void;
      autoRotate: boolean;
      autoRotateSpeed: number;
      enableDamping: boolean;
      dampingFactor: number;
      target: THREE.Vector3;
      minDistance: number;
      maxDistance: number;
    } | null = null;
    let envRenderTarget: THREE.WebGLRenderTarget | null = null;
    let gridHelper: THREE.GridHelper | null = null;
    let mixer: THREE.AnimationMixer | null = null;
    let loadedRoot: THREE.Object3D | null = null;
    let resizeObserver: ResizeObserver | null = null;
    let removeListeners: (() => void) | null = null;

    setLoading(true);
    setError("");
    setStats(null);
    setActiveClipIndex(0);
    setAnimPlaying(!prefersReducedMotion());

    if (sizeBytes > MAX_MODEL_BYTES) {
      setLoading(false);
      setError(`3D 模型体积超过 ${Math.round(MAX_MODEL_BYTES / 1024 / 1024)} MB 浏览器预览上限，请下载原文件查看`);
      return () => controller.abort();
    }

    void (async () => {
      try {
        // Download model bytes and Three.js runtime modules in parallel.
        const [
          buffer,
          THREE_MOD,
          { OrbitControls },
          { RoomEnvironment },
        ] = await Promise.all([
          (async () => {
            const response = await fetch(src, { credentials: "same-origin", signal: controller.signal });
            if (!response.ok) throw new Error(`模型下载失败 (HTTP ${response.status})`);
            const contentLength = Number(response.headers.get("content-length") ?? "0");
            if (contentLength > MAX_MODEL_BYTES) {
              throw new Error(`3D 模型体积超过 ${Math.round(MAX_MODEL_BYTES / 1024 / 1024)} MB 浏览器预览上限`);
            }
            const ab = await response.arrayBuffer();
            if (ab.byteLength > MAX_MODEL_BYTES) {
              throw new Error(`3D 模型体积超过 ${Math.round(MAX_MODEL_BYTES / 1024 / 1024)} MB 浏览器预览上限`);
            }
            return ab;
          })(),
          import("../three-runtime.js").then((runtime) => runtime.THREE_MOD),
          import("three/examples/jsm/controls/OrbitControls.js"),
          import("three/examples/jsm/environments/RoomEnvironment.js"),
        ]);

        if (disposed || controller.signal.aborted || !mountRef.current) return;

        const lowerExt = ext.toLowerCase();
        let root: THREE.Object3D;
        let clips: THREE.AnimationClip[] = [];

        try {
          if (lowerExt === "glb" || lowerExt === "gltf" || lowerExt === "vrm") {
            const { GLTFLoader } = await import("three/examples/jsm/loaders/GLTFLoader.js");
            const loader = new GLTFLoader();
            const gltf = await new Promise<{ scene: THREE.Group; animations: THREE.AnimationClip[] }>((resolve, reject) => {
              loader.parse(buffer, "", resolve, reject);
            });
            root = gltf.scene;
            clips = gltf.animations ?? [];
          } else if (lowerExt === "obj") {
            const { OBJLoader } = await import("three/examples/jsm/loaders/OBJLoader.js");
            const loader = new OBJLoader();
            const text = new TextDecoder().decode(buffer);
            root = loader.parse(text);
            root.traverse((obj) => {
              const mesh = obj as THREE.Mesh;
              if (!mesh.isMesh) return;
              if (!mesh.geometry.attributes.normal) {
                mesh.geometry.computeVertexNormals();
              }
              // Only provide a studio PBR fallback if OBJ has no custom texture/material; dispose replaced default
              const hasVertexColors = Boolean(mesh.geometry.attributes.color);
              const existing = mesh.material;
              if (!existing || (!Array.isArray(existing) && existing.type === "MeshPhongMaterial" && !(existing as THREE.MeshPhongMaterial).map)) {
                disposeMaterials(existing);
                mesh.material = new THREE_MOD.MeshStandardMaterial({
                  color: hasVertexColors ? 0xffffff : 0xd0d6e0,
                  vertexColors: hasVertexColors,
                  roughness: 0.45,
                  metalness: 0.15,
                });
              }
            });
          } else if (lowerExt === "fbx") {
            const { FBXLoader } = await import("three/examples/jsm/loaders/FBXLoader.js");
            const loader = new FBXLoader();
            root = loader.parse(buffer, "");
            clips = (root as THREE.Group & { animations?: THREE.AnimationClip[] }).animations ?? [];
          } else {
            const { parseModelFile } = await import("../model-formats.js");
            root = await parseModelFile(lowerExt, buffer);
            clips = root.animations;
          }
        } catch (parseErr) {
          const detail = parseErr instanceof Error ? parseErr.message : String(parseErr);
          if (lowerExt === "gltf" || lowerExt === "fbx") {
            throw new Error(`模型解析失败（单文件预览不支持外链 .bin / 贴图资源）：${detail}`);
          }
          throw parseErr;
        }

        if (disposed || !mountRef.current) {
          disposeObject3D(root);
          return;
        }

        const rawBox = new THREE_MOD.Box3().setFromObject(root);
        if (rawBox.isEmpty()) {
          disposeObject3D(root);
          throw new Error("模型中未包含可渲染的 3D 网格");
        }
        loadedRoot = root;

        const width = Math.max(1, container.clientWidth);
        const height = Math.max(1, container.clientHeight);

        const scene = new THREE_MOD.Scene();
        const camera = new THREE_MOD.PerspectiveCamera(45, width / height, 0.01, 2000);
        camera.position.set(2.4, 1.8, 3.2);

        renderer = new THREE_MOD.WebGLRenderer({ antialias: true, alpha: true, powerPreference: "high-performance" });
        renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
        renderer.setSize(width, height);
        renderer.outputColorSpace = THREE_MOD.SRGBColorSpace;
        renderer.toneMapping = THREE_MOD.ACESFilmicToneMapping;
        renderer.toneMappingExposure = 1.05;
        container.innerHTML = "";
        container.appendChild(renderer.domElement);

        // Studio PBR environment lighting (dispose temporary scene & generator right after baking PMREM).
        const envScene = new RoomEnvironment();
        const localPmrem = new THREE_MOD.PMREMGenerator(renderer);
        envRenderTarget = localPmrem.fromScene(envScene, 0.04);
        scene.environment = envRenderTarget.texture;
        envScene.dispose();
        localPmrem.dispose();

        const hemiLight = new THREE_MOD.HemisphereLight(0xffffff, 0x333844, 0.65);
        scene.add(hemiLight);

        const keyLight = new THREE_MOD.DirectionalLight(0xffffff, 1.35);
        keyLight.position.set(5, 8, 6);
        scene.add(keyLight);

        const rimLight = new THREE_MOD.DirectionalLight(0x9ec5ff, 0.55);
        rimLight.position.set(-6, 4, -5);
        scene.add(rimLight);

        const initialCfg = BG_PRESETS[optionsRef.current.bgPreset];
        gridHelper = new THREE_MOD.GridHelper(6, 24, initialCfg.gridPrimary, initialCfg.gridSecondary);
        gridHelper.visible = optionsRef.current.showGrid;
        scene.add(gridHelper);

        controls = new OrbitControls(camera, renderer.domElement);
        controls.enableDamping = true;
        controls.dampingFactor = 0.07;
        controls.autoRotate = optionsRef.current.autoRotate;
        controls.autoRotateSpeed = 1.8;

        // Normalize model scale & place bottom on y=0
        const size = rawBox.getSize(new THREE_MOD.Vector3());
        const center = rawBox.getCenter(new THREE_MOD.Vector3());
        const maxDim = Math.max(size.x, size.y, size.z, 0.001);
        const targetExtent = 2.4;
        const scale = targetExtent / maxDim;
        root.scale.multiplyScalar(scale);
        root.position.set(
          -center.x * scale,
          -rawBox.min.y * scale,
          -center.z * scale,
        );

        const fittedBox = new THREE_MOD.Box3().setFromObject(root);
        const fittedCenter = fittedBox.getCenter(new THREE_MOD.Vector3());
        const fittedSphere = fittedBox.getBoundingSphere(new THREE_MOD.Sphere());
        const radius = Math.max(0.5, fittedSphere.radius);
        const defaultCamPos = new THREE_MOD.Vector3(
          fittedCenter.x + radius * 1.65,
          fittedCenter.y + radius * 1.05,
          fittedCenter.z + radius * 1.95,
        );

        scene.add(root);
        loadedRoot = root;

        let resetAnim: { start: number; fromPos: THREE.Vector3; fromTarget: THREE.Vector3 } | null = null;
        const resetView = (smooth = true) => {
          if (!controls) return;
          controls.minDistance = radius * 0.25;
          controls.maxDistance = radius * 12;
          if (!smooth || prefersReducedMotion()) {
            resetAnim = null;
            camera.position.copy(defaultCamPos);
            controls.target.copy(fittedCenter);
            controls.update();
            return;
          }
          resetAnim = {
            start: performance.now(),
            fromPos: camera.position.clone(),
            fromTarget: controls.target.clone(),
          };
        };
        resetView(false);

        // Animation mixer
        let currentAction: THREE.AnimationAction | null = null;
        let isPlayingAnim = clips.length > 0 && !prefersReducedMotion();
        if (clips.length > 0) {
          mixer = new THREE_MOD.AnimationMixer(root);
          currentAction = mixer.clipAction(clips[0]);
          currentAction.play();
          currentAction.paused = !isPlayingAnim;
        }

        const applyWireframe = (enabled: boolean) => {
          root.traverse((obj) => {
            const mesh = obj as THREE.Mesh;
            if (!mesh.isMesh) return;
            const mats = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : [];
            for (const mat of mats) {
              if ("wireframe" in mat) {
                (mat as THREE.MeshStandardMaterial).wireframe = enabled;
              }
            }
          });
        };

        // Sync active toolbar options immediately after load
        if (optionsRef.current.wireframe) {
          applyWireframe(true);
        }

        sceneControlRef.current = {
          resetView,
          setWireframe: applyWireframe,
          setGridVisible: (visible: boolean) => {
            if (gridHelper) gridHelper.visible = visible;
          },
          setAutoRotate: (enabled: boolean) => {
            if (controls) controls.autoRotate = enabled;
          },
          setBgPreset: (preset: BackgroundPreset) => {
            const cfg = BG_PRESETS[preset];
            if (gridHelper) {
              scene.remove(gridHelper);
              disposeGridHelper(gridHelper);
            }
            gridHelper = new THREE_MOD.GridHelper(6, 24, cfg.gridPrimary, cfg.gridSecondary);
            gridHelper.visible = optionsRef.current.showGrid;
            scene.add(gridHelper);
          },
          setAnimation: (index: number, playing: boolean) => {
            isPlayingAnim = playing;
            if (!mixer || clips.length === 0) return;
            const safeIdx = Math.max(0, Math.min(clips.length - 1, index));
            const nextAction = mixer.clipAction(clips[safeIdx]);
            if (currentAction !== nextAction) {
              if (currentAction && !prefersReducedMotion()) {
                nextAction.reset().play();
                currentAction.crossFadeTo(nextAction, 0.25, false);
              } else {
                currentAction?.stop();
                nextAction.reset().play();
              }
              currentAction = nextAction;
            }
            if (currentAction) {
              currentAction.paused = !playing;
            }
          },
        };

        setStats(collectStats(root, clips));
        setLoading(false);

        let contextLost = false;
        const onContextLost = (event: Event) => {
          event.preventDefault();
          contextLost = true;
          if (rafId) {
            window.cancelAnimationFrame(rafId);
            rafId = 0;
          }
        };
        renderer.domElement.addEventListener("webglcontextlost", onContextLost);

        const clock = new THREE_MOD.Clock();
        let needsRender = true;
        const scheduleRender = () => {
          needsRender = true;
          if (disposed || contextLost || document.hidden || rafId) return;
          rafId = window.requestAnimationFrame(animate);
        };
        const cancelResetAnim = () => { resetAnim = null; };
        controls?.addEventListener?.("change", scheduleRender);
        controls?.addEventListener?.("start", cancelResetAnim);

        const animate = () => {
          rafId = 0;
          if (disposed || contextLost || document.hidden) return;
          const delta = Math.min(0.1, clock.getDelta());
          const animatingClip = Boolean(mixer && isPlayingAnim);
          const rotating = Boolean(controls?.autoRotate);
          let resetting = false;
          if (resetAnim && controls) {
            const t = Math.min(1, (performance.now() - resetAnim.start) / 300);
            const eased = 1 - Math.pow(1 - t, 3);
            camera.position.lerpVectors(resetAnim.fromPos, defaultCamPos, eased);
            controls.target.lerpVectors(resetAnim.fromTarget, fittedCenter, eased);
            needsRender = true;
            if (t >= 1) resetAnim = null;
            else resetting = true;
          }
          if (animatingClip && mixer) {
            mixer.update(delta);
            needsRender = true;
          }
          const damped = Boolean(controls?.update());
          if (damped || rotating) needsRender = true;
          if (needsRender) {
            needsRender = false;
            renderer?.render(scene, camera);
          }
          if (animatingClip || rotating || damped || resetting) {
            rafId = window.requestAnimationFrame(animate);
          }
        };

        const prevResetView = sceneControlRef.current.resetView;
        const prevSetWireframe = sceneControlRef.current.setWireframe;
        const prevSetGridVisible = sceneControlRef.current.setGridVisible;
        const prevSetAutoRotate = sceneControlRef.current.setAutoRotate;
        const prevSetBgPreset = sceneControlRef.current.setBgPreset;
        const prevSetAnimation = sceneControlRef.current.setAnimation;
        sceneControlRef.current = {
          resetView: () => { prevResetView(); scheduleRender(); },
          setWireframe: (enabled) => { prevSetWireframe(enabled); scheduleRender(); },
          setGridVisible: (visible) => { prevSetGridVisible(visible); scheduleRender(); },
          setAutoRotate: (enabled) => { prevSetAutoRotate(enabled); scheduleRender(); },
          setBgPreset: (preset) => { prevSetBgPreset(preset); scheduleRender(); },
          setAnimation: (index, playing) => { prevSetAnimation(index, playing); clock.getDelta(); scheduleRender(); },
        };

        const onVisibilityChange = () => {
          if (document.hidden && rafId) {
            window.cancelAnimationFrame(rafId);
            rafId = 0;
          } else if (!document.hidden) {
            clock.getDelta();
            scheduleRender();
          }
        };
        document.addEventListener("visibilitychange", onVisibilityChange);
        const canvasEl = renderer.domElement;
        const activeControls = controls;
        removeListeners = () => {
          document.removeEventListener("visibilitychange", onVisibilityChange);
          canvasEl.removeEventListener("webglcontextlost", onContextLost);
          activeControls?.removeEventListener?.("change", scheduleRender);
          activeControls?.removeEventListener?.("start", cancelResetAnim);
        };
        scheduleRender();

        let lastW = width;
        let lastH = height;
        resizeObserver = new ResizeObserver(() => {
          if (!mountRef.current || !renderer) return;
          const nextW = Math.max(1, mountRef.current.clientWidth);
          const nextH = Math.max(1, mountRef.current.clientHeight);
          if (nextW === lastW && nextH === lastH) return;
          lastW = nextW;
          lastH = nextH;
          camera.aspect = nextW / nextH;
          camera.updateProjectionMatrix();
          renderer.setSize(nextW, nextH);
          scheduleRender();
        });
        resizeObserver.observe(container);
      } catch (err) {
        if (loadedRoot) {
          disposeObject3D(loadedRoot);
          loadedRoot = null;
        }
        if (!disposed && !controller.signal.aborted) {
          setLoading(false);
          setError(err instanceof Error ? err.message : "3D 模型加载失败");
        }
      }
    })();

    return () => {
      disposed = true;
      controller.abort();
      sceneControlRef.current = null;
      window.cancelAnimationFrame(rafId);
      removeListeners?.();
      resizeObserver?.disconnect();
      mixer?.stopAllAction();
      controls?.dispose();
      disposeGridHelper(gridHelper);
      if (loadedRoot) {
        disposeObject3D(loadedRoot);
      }
      envRenderTarget?.dispose();
      if (renderer) {
        renderer.dispose();
        renderer.forceContextLoss();
        renderer.domElement.remove();
      }
    };
  }, [itemId, ext, sizeBytes, src]);

  useEffect(() => {
    sceneControlRef.current?.setWireframe(wireframe);
  }, [wireframe]);

  useEffect(() => {
    sceneControlRef.current?.setGridVisible(showGrid);
  }, [showGrid]);

  useEffect(() => {
    sceneControlRef.current?.setAutoRotate(autoRotate);
  }, [autoRotate]);

  useEffect(() => {
    sceneControlRef.current?.setBgPreset(bgPreset);
  }, [bgPreset]);

  useEffect(() => {
    sceneControlRef.current?.setAnimation(activeClipIndex, animPlaying);
  }, [activeClipIndex, animPlaying]);

  const cycleBgPreset = useCallback(() => {
    setBgPreset((prev) => (prev === "studio" ? "neutral" : prev === "neutral" ? "light" : "studio"));
  }, []);

  return (
    <div
      className={`model3d-stage is-bg-${bgPreset}${!loading && !error ? " is-ready" : ""}`}
      style={{ background: BG_PRESETS[bgPreset].css }}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      onWheel={(event) => event.stopPropagation()}
    >
      <div ref={mountRef} className="model3d-canvas-host" aria-label="3D 模型交互视图" />

      {loading && (
        <div className="model3d-overlay-status">
          <LoaderCircle size={22} className="spin" />
          <span>正在加载 {ext.toUpperCase()} 3D 模型…</span>
        </div>
      )}

      {error && (
        <div className="model3d-overlay-status is-error" role="alert">
          <Box size={22} />
          <span>{error}</span>
        </div>
      )}

      {stats && !loading && !error && (
        <div className="model3d-stats-badge">
          <span>{ext.toUpperCase()}</span>
          <span>{stats.meshes} 网格</span>
          <span>{stats.triangles.toLocaleString()} 三角面</span>
          {stats.animations.length > 0 && <span>{stats.animations.length} 动画</span>}
        </div>
      )}

      {!loading && !error && (
        <div className="model3d-toolbar" role="toolbar" aria-label="3D 预览控制">
          <button
            type="button"
            className="media-ctrl-btn"
            onClick={() => sceneControlRef.current?.resetView()}
            title="重置视角"
            aria-label="重置视角"
          >
            <RotateCcw size={15} />
            <span>重置</span>
          </button>
          <button
            type="button"
            className={`media-ctrl-btn${autoRotate ? " is-active" : ""}`}
            onClick={() => setAutoRotate((v) => !v)}
            title="自动旋转"
            aria-label="自动旋转"
            aria-pressed={autoRotate}
          >
            <RefreshCw size={15} />
            <span>旋转</span>
          </button>
          <button
            type="button"
            className={`media-ctrl-btn${wireframe ? " is-active" : ""}`}
            onClick={() => setWireframe((v) => !v)}
            title="线框模式"
            aria-label="线框模式"
            aria-pressed={wireframe}
          >
            <Box size={15} />
            <span>线框</span>
          </button>
          <button
            type="button"
            className={`media-ctrl-btn${showGrid ? " is-active" : ""}`}
            onClick={() => setShowGrid((v) => !v)}
            title="显示/隐藏网格"
            aria-label="网格"
            aria-pressed={showGrid}
          >
            <Grid3x3 size={15} />
            <span>网格</span>
          </button>
          <button
            type="button"
            className="media-ctrl-btn"
            onClick={cycleBgPreset}
            title={`切换背景（当前：${BG_PRESETS[bgPreset].label}）`}
            aria-label="切换背景"
          >
            <SunMedium size={15} />
            <span>{BG_PRESETS[bgPreset].label}</span>
          </button>

          {stats && stats.animations.length > 0 && (
            <div className="model3d-anim-controls">
              <button
                type="button"
                className="media-ctrl-btn"
                onClick={() => setAnimPlaying((v) => !v)}
                title={animPlaying ? "暂停动画" : "播放动画"}
                aria-label={animPlaying ? "暂停动画" : "播放动画"}
              >
                {animPlaying ? <Pause size={14} /> : <Play size={14} />}
              </button>
              {stats.animations.length > 1 && (
                <select
                  className="media-rate-select"
                  value={activeClipIndex}
                  aria-label="选择模型动画"
                  onChange={(event) => {
                    setActiveClipIndex(Number(event.target.value));
                    setAnimPlaying(true);
                  }}
                >
                  {stats.animations.map((name, index) => (
                    <option key={`${index}-${name}`} value={index}>{name}</option>
                  ))}
                </select>
              )}
            </div>
          )}
        </div>
      )}

      <div className="model3d-hint">左键旋转 · 右键平移 · 滚轮缩放</div>
    </div>
  );
});
