import { syncPersonaThemePacks } from "./persona-themes";
import { syncStickerPacks } from "./sticker-assets";

let tail: Promise<unknown> = Promise.resolve();

/** 串行执行资源包落盘后的配置与文件同步，避免并发下载互相覆盖 */
export function withPackEffects<T>(work: () => Promise<T> | T): Promise<T> {
  const run = tail.then(work, work);
  tail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export function syncInstalledPackEffects(options: {
  migrate?: boolean;
} = {}): Promise<void> {
  return withPackEffects(async () => {
    await syncPersonaThemePacks({ selectLatest: options.migrate === true });
    await syncStickerPacks({ updateSelection: options.migrate === true });
  });
}
