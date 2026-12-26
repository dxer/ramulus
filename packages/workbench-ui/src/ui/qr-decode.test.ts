// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { encodeQrMatrix } from "./QrCode.tsx";
import { decodeQrFromImageData, decodeQrFromVideoFrame, requestQrCameraStream } from "./qr-decode.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

function rasterize(
  value: string,
  options: { scale?: number; quietZone?: number; invert?: boolean; vignette?: boolean; perspective?: number } = {},
) {
  const qr = encodeQrMatrix(value);
  const scale = options.scale ?? 4;
  const quietZone = options.quietZone ?? 4;
  const dim = (qr.size + quietZone * 2) * scale;
  const rgba = new Uint8ClampedArray(dim * dim * 4);
  for (let y = 0; y < dim; y++) {
    for (let x = 0; x < dim; x++) {
      const perspective = 1 + (options.perspective ?? 0) * (y / dim - 0.5);
      const sourceX = (x - dim / 2) / perspective + dim / 2;
      const mr = Math.floor(y / scale) - quietZone;
      const mc = Math.floor(sourceX / scale) - quietZone;
      const dark = mr >= 0 && mr < qr.size && mc >= 0 && mc < qr.size && Boolean(qr.modules[mr]?.[mc]);
      const shade = options.vignette ? Math.round((22 * Math.hypot(x - dim / 2, y - dim / 2)) / (dim / 2)) : 0;
      const light = Math.min(255, 244 - shade);
      const darkValue = Math.min(255, 24 + shade);
      const valueAtPixel = options.invert ? (dark ? light : darkValue) : dark ? darkValue : light;
      const off = (y * dim + x) * 4;
      rgba[off] = valueAtPixel;
      rgba[off + 1] = valueAtPixel;
      rgba[off + 2] = valueAtPixel;
      rgba[off + 3] = 255;
    }
  }
  return { rgba, width: dim, height: dim, qr };
}

describe("qr-decode fallback", () => {
  it("decodes a dense Version 15+ invite with local brightness variation and module noise", () => {
    const invite = `ramulus-invite:${"dense-pairing-payload-0123456789abcdef".repeat(20)}`;
    const image = rasterize(invite, { scale: 4, vignette: true, perspective: 0.005 });
    expect(image.qr.version).toBeGreaterThanOrEqual(15);
    // Flip two complete module samples. The block-level Reed–Solomon pass
    // should recover the resulting codeword errors.
    for (const [mx, my] of [
      [20, 22],
      [image.qr.size - 23, image.qr.size - 24],
      [34, 41],
      [48, 56],
    ] as const) {
      const x = (mx + 4) * 4 + 1;
      const y = (my + 4) * 4 + 1;
      const off = (y * image.width + x) * 4;
      image.rgba[off] = 255 - image.rgba[off]!;
      image.rgba[off + 1] = image.rgba[off];
      image.rgba[off + 2] = image.rgba[off];
    }
    expect(decodeQrFromImageData(image.rgba, image.width, image.height)).toBe(invite);
  });

  it("accepts inverted QR polarity", () => {
    const invite = "https://relay.example.test/invite#dense-inverted";
    const image = rasterize(invite, { invert: true });
    expect(decodeQrFromImageData(image.rgba, image.width, image.height)).toBe(invite);
  });

  it("requests HD rear camera first and retries baseline constraints on WebKit", async () => {
    const getUserMedia = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error("too large"), { name: "OverconstrainedError" }))
      .mockResolvedValueOnce({ getTracks: () => [] } as unknown as MediaStream);
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia } });

    await requestQrCameraStream();

    expect(getUserMedia).toHaveBeenNthCalledWith(1, {
      video: {
        facingMode: { ideal: "environment" },
        width: { ideal: 1920, min: 1280 },
        height: { ideal: 1080, min: 720 },
      },
      audio: false,
    });
    expect(getUserMedia).toHaveBeenNthCalledWith(2, {
      video: { facingMode: { ideal: "environment" } },
      audio: false,
    });
  });

  it("samples a centered ROI before the full frame for video fallback", async () => {
    const drawImage = vi.fn();
    const getImageData = vi.fn(() => new ImageData(640, 640));
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage,
      getImageData,
      imageSmoothingEnabled: true,
    } as unknown as CanvasRenderingContext2D);
    const video = { readyState: 3, videoWidth: 1920, videoHeight: 1080 } as HTMLVideoElement;

    await decodeQrFromVideoFrame(video);

    expect(drawImage.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(drawImage.mock.calls[0]?.[3]).toBeCloseTo(842.4, 0);
    expect(drawImage.mock.calls[0]?.[4]).toBeCloseTo(842.4, 0);
    expect(drawImage.mock.calls.at(-1)?.[1]).toBe(0);
  });
});
