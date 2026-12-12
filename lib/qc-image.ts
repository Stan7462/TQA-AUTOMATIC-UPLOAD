export async function compactJpeg(source: HTMLCanvasElement, maxBytes: number, maxDimension = 1600): Promise<Blob> {
  const longest = Math.max(source.width, source.height);
  let dimension = Math.min(longest, maxDimension);
  while (dimension >= 240 || dimension === longest) {
    const scale = Math.min(1, dimension / longest);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(source.width * scale));
    canvas.height = Math.max(1, Math.round(source.height * scale));
    const context = canvas.getContext("2d");
    if (!context) throw new Error("This browser could not prepare the image.");
    context.drawImage(source, 0, 0, canvas.width, canvas.height);
    for (const quality of [0.88, 0.82, 0.75, 0.68, 0.6]) {
      const jpeg = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
      if (jpeg && jpeg.size >= 500 && jpeg.size <= maxBytes) return jpeg;
    }
    dimension = Math.floor(dimension * 0.78);
  }
  throw new Error("This image could not be prepared for upload. Try another image.");
}

export async function savedImageAsJpeg(blob: Blob, maxBytes: number): Promise<Blob> {
  let source: ImageBitmap | HTMLImageElement;
  let temporaryUrl: string | null = null;
  try { source = await createImageBitmap(blob); }
  catch {
    temporaryUrl = URL.createObjectURL(blob);
    const image = new Image();
    image.src = temporaryUrl;
    try { await image.decode(); }
    catch { URL.revokeObjectURL(temporaryUrl); throw new Error("A saved picture could not be opened. Retake it and try again."); }
    source = image;
  }
  const bitmap = typeof ImageBitmap !== "undefined" && source instanceof ImageBitmap;
  try {
    const width = bitmap ? (source as ImageBitmap).width : (source as HTMLImageElement).naturalWidth;
    const height = bitmap ? (source as ImageBitmap).height : (source as HTMLImageElement).naturalHeight;
    const scale = Math.min(1, 1600 / Math.max(width, height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    canvas.getContext("2d")?.drawImage(source, 0, 0, canvas.width, canvas.height);
    return await compactJpeg(canvas, maxBytes);
  } finally {
    if (bitmap) (source as ImageBitmap).close();
    if (temporaryUrl) URL.revokeObjectURL(temporaryUrl);
  }
}

