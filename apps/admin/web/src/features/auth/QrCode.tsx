import QRCode from "qrcode";
import { useMemo } from "react";

/**
 * Renders a QR code as inline SVG built from the module matrix. The `qrcode` library only computes the
 * matrix here; no HTML string is ever injected, so there is no `dangerouslySetInnerHTML` and nothing
 * leaves the browser. The white tile stays white in dark mode because scanners need the contrast.
 */
export function QrCode({ text, label, className = "size-52" }: { text: string; label: string; className?: string }) {
  const { size, path } = useMemo(() => {
    const qr = QRCode.create(text, { errorCorrectionLevel: "M" });
    const n = qr.modules.size;
    let d = "";
    for (let y = 0; y < n; y += 1) {
      for (let x = 0; x < n; x += 1) {
        if (qr.modules.get(x, y)) d += `M${x + 4} ${y + 4}h1v1h-1z`;
      }
    }
    return { size: n + 8, path: d };
  }, [text]);

  return (
    <svg viewBox={`0 0 ${size} ${size}`} className={`${className} rounded-2xl border border-line bg-white`} role="img" aria-label={label} shapeRendering="crispEdges">
      <rect width={size} height={size} fill="#ffffff" />
      <path d={path} fill="#111111" />
    </svg>
  );
}
