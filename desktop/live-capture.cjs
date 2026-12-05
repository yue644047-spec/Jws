const COMPANION_TITLE = /直播伴侣|StreamingTool|Douyin Live Studio/i;

/** Capture only a companion window explicitly returned to this trusted renderer. */
function createLiveCaptureBridge(desktopCapturer, authorize) {
  let allowed = new Set();
  let busy = false;
  return {
    async list(event) {
      authorize(event);
      const sources = await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 0, height: 0 }, fetchWindowIcons: false });
      const companions = sources.filter(source => COMPANION_TITLE.test(source.name));
      allowed = new Set(companions.map(source => source.id));
      return companions.map(source => ({ id: source.id, title: source.name }));
    },
    async frame(event, id) {
      authorize(event);
      if (typeof id !== 'string' || !allowed.has(id)) throw new Error('请先选择自己的直播伴侣窗口');
      if (busy) throw new Error('正在读取上一帧');
      busy = true;
      try {
        const sources = await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 1920, height: 1080 }, fetchWindowIcons: false });
        const source = sources.find(item => item.id === id && COMPANION_TITLE.test(item.name));
        if (!source || source.thumbnail.isEmpty()) throw new Error('直播伴侣窗口不可用，请打开窗口后重新选择');
        return { dataUrl: source.thumbnail.toDataURL(), ...source.thumbnail.getSize() };
      } finally { busy = false; }
    },
  };
}

module.exports = { createLiveCaptureBridge };
