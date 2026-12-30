import type sharp from "sharp";

type SharpFn = typeof sharp;

let sharpPromise: Promise<SharpFn> | null = null;

export function loadSharp(): Promise<SharpFn> {
  sharpPromise ??= import("sharp").then((mod) => {
    const fn = ("default" in mod ? mod.default : mod) as SharpFn;
    // Disable libvips operation cache so Windows does not retain open file handles on Vault objects/thumbs.
    fn.cache(false);
    return fn;
  });
  return sharpPromise;
}
