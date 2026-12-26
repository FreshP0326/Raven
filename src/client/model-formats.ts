import { DoubleSide, LoadingManager, Mesh, MeshStandardMaterial, Points, PointsMaterial, type BufferGeometry, type Object3D } from "three";

function geometryObject(geometry: BufferGeometry, points = false) {
  const vertexColors = Boolean(geometry.getAttribute("color"));
  if (points) return new Points(geometry, new PointsMaterial({ size: 2, sizeAttenuation: false, vertexColors }));
  if (!geometry.getAttribute("normal")) geometry.computeVertexNormals();
  return new Mesh(geometry, new MeshStandardMaterial({ vertexColors, side: DoubleSide }));
}

export async function parseModelFile(ext: string, bytes: ArrayBuffer): Promise<Object3D> {
  const manager = new LoadingManager();
  manager.setURLModifier((url) => {
    if (/^(blob:|data:)/i.test(url)) return url;
    throw new Error("模型引用了未打包的外部资源");
  });
  switch (ext) {
    case "stl": {
      const { STLLoader } = await import("three/examples/jsm/loaders/STLLoader.js");
      return geometryObject(new STLLoader(manager).parse(bytes));
    }
    case "ply": {
      const { PLYLoader } = await import("three/examples/jsm/loaders/PLYLoader.js");
      const geometry = new PLYLoader(manager).parse(bytes);
      return geometryObject(geometry, !geometry.index && !geometry.getAttribute("uv"));
    }
    case "vtk": {
      const { VTKLoader } = await import("three/examples/jsm/loaders/VTKLoader.js");
      return geometryObject(new VTKLoader(manager).parse(bytes, ""));
    }
    case "pcd": {
      const { PCDLoader } = await import("three/examples/jsm/loaders/PCDLoader.js");
      return new PCDLoader(manager).parse(bytes);
    }
    case "xyz": {
      const { XYZLoader } = await import("three/examples/jsm/loaders/XYZLoader.js");
      // The installed typings still describe the legacy callback API.
      const geometry = new XYZLoader(manager).parse(new TextDecoder().decode(bytes), () => undefined);
      if (!("isBufferGeometry" in geometry)) throw new Error("无效的 XYZ 点云");
      return geometryObject(geometry as BufferGeometry, true);
    }
    case "3ds": {
      const { TDSLoader } = await import("three/examples/jsm/loaders/TDSLoader.js");
      return new TDSLoader(manager).parse(bytes, "");
    }
    case "3mf": {
      const { ThreeMFLoader } = await import("three/examples/jsm/loaders/3MFLoader.js");
      return new ThreeMFLoader(manager).parse(bytes);
    }
    case "amf": {
      const { AMFLoader } = await import("three/examples/jsm/loaders/AMFLoader.js");
      return new AMFLoader(manager).parse(bytes);
    }
    case "dae": {
      const { ColladaLoader } = await import("three/examples/jsm/loaders/ColladaLoader.js");
      const asset = new ColladaLoader(manager).parse(new TextDecoder().decode(bytes), "");
      if (!asset) throw new Error("无效的 Collada 文件");
      return asset.scene;
    }
    case "kmz": {
      const { KMZLoader } = await import("three/examples/jsm/loaders/KMZLoader.js");
      return new KMZLoader(manager).parse(bytes).scene;
    }
    case "vox": {
      const { VOXLoader } = await import("three/examples/jsm/loaders/VOXLoader.js");
      return new VOXLoader(manager).parse(bytes).scene;
    }
    case "usdz":
    case "usdc": {
      const { USDLoader } = await import("three/examples/jsm/loaders/USDLoader.js");
      return new USDLoader(manager).parse(bytes);
    }
    default: throw new Error("暂不支持此模型格式");
  }
}
