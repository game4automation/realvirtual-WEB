// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Attachment intake of the AI prompt (plan-2479): acceptance from paste, drop and file picker, the
 * limits with one message per refused file, image preparation and the release of decoded bitmaps.
 * Synthetic images are drawn in the test; nothing here is customer data.
 */

import { describe, expect, it, vi } from 'vitest';
import {
  AI_CONTROL_OFF_MESSAGE,
  MAX_ATTACHMENTS,
  MAX_IMAGE_EDGE,
  acceptAttachments,
  attachmentKind,
  filesFromTransfer,
  readImageSize,
  transferHasFiles,
  type AttachmentImageDeps,
  type AttachmentIntake,
} from '../../realvirtual-WebViewer-Private~/src/plugins/ai-prompt/ai-prompt-attachments';
import type { AiPromptAttachment } from '../../realvirtual-WebViewer-Private~/src/plugins/ai-prompt/ai-prompt-parser';

async function drawn(width: number, height: number, type: string, name: string): Promise<File> {
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext('2d')!;
  context.fillStyle = '#3399cc';
  context.fillRect(0, 0, width, height);
  return new File([await canvas.convertToBlob({ type })], name, { type });
}

async function dimensions(blob: Blob): Promise<{ width: number; height: number }> {
  const bitmap = await createImageBitmap(blob);
  const size = { width: bitmap.width, height: bitmap.height };
  bitmap.close();
  return size;
}

function makeIntake(overrides: Partial<AttachmentIntake> = {}) {
  const added: AiPromptAttachment[] = [];
  const state = { conversation: 'conversation-1', aiControl: true, pending: [] as AiPromptAttachment[] };
  const intake: AttachmentIntake = {
    aiControlOn: () => state.aiControl,
    conversationId: () => state.conversation,
    pending: () => state.pending,
    add: (items) => { added.push(...items); },
    ...overrides,
  };
  return { intake, added, state };
}

/** Image deps that record every decoded bitmap and whether it was closed again. */
function trackedDeps(overrides: Partial<AttachmentImageDeps> = {}) {
  const bitmaps: { bitmap: ImageBitmap; closed: boolean }[] = [];
  const deps: AttachmentImageDeps = {
    async createImageBitmap(blob) {
      const bitmap = await createImageBitmap(blob);
      const record = { bitmap, closed: false };
      const close = bitmap.close.bind(bitmap);
      bitmap.close = () => { record.closed = true; close(); };
      bitmaps.push(record);
      return bitmap;
    },
    encode: async (bitmap, width, height, type, quality) => {
      const canvas = new OffscreenCanvas(width, height);
      canvas.getContext('2d')!.drawImage(bitmap, 0, 0, width, height);
      return canvas.convertToBlob({ type, quality });
    },
    ...overrides,
  };
  return { deps, bitmaps };
}

const pending = (name: string, size: number): AiPromptAttachment => ({
  id: crypto.randomUUID(), name, size, kind: 'file', blob: new Blob([]),
});

describe('attachment acceptance', () => {
  it('accepts a file from each entry: picker list, drop and paste (DataTransfer)', async () => {
    const dropped = new DataTransfer();
    dropped.items.add(new File(['PROGRAM main'], 'cell.st'));
    const pasted = new DataTransfer();
    pasted.items.add(await drawn(8, 8, 'image/png', 'image.png'));
    const textPaste = new DataTransfer();
    textPaste.setData('text/plain', 'just words');

    expect(transferHasFiles(dropped)).toBe(true);
    expect(transferHasFiles(pasted)).toBe(true);
    // Plain text paste is not an attachment and stays with the field.
    expect(transferHasFiles(textPaste)).toBe(false);
    expect(filesFromTransfer(textPaste)).toEqual([]);

    const { intake, added } = makeIntake();
    const picker = [new File(['a,b'], 'table.csv', { type: 'text/csv' })];
    for (const files of [picker, filesFromTransfer(dropped), filesFromTransfer(pasted)]) {
      const result = await acceptAttachments(files, intake);
      expect(result.messages).toEqual([]);
    }
    expect(added.map((item) => `${item.kind}:${item.name}`)).toEqual(['text:table.csv', 'text:cell.st', 'image:image.png']);
    for (const item of added) expect(item.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(added[1]!.size).toBe(added[1]!.blob.size);
  });

  it('judges by extension: an empty MIME type is fine, executables are refused', async () => {
    expect(attachmentKind('cell.ST')).toBe('text');
    expect(attachmentKind('part.step')).toBe('file');
    expect(attachmentKind('shot.JPEG')).toBe('image');
    for (const bad of ['setup.exe', 'run.bat', 'x.ps1', 'lib.dll', 'a.sh', 'noextension', 'app.js', 'x.msi', 'y.cmd']) {
      expect(attachmentKind(bad), bad).toBeNull();
    }
    const { intake, added } = makeIntake();
    const result = await acceptAttachments([
      new File(['x'], 'cell.st', { type: '' }),
      new File(['MZ'], 'setup.exe', { type: 'application/x-msdownload' }),
      new File(['x'], 'renamed.pdf.exe', { type: 'application/pdf' }),
    ], intake);
    expect(added.map((item) => item.name)).toEqual(['cell.st']);
    expect(result.messages).toEqual([
      '"setup.exe" is not a supported file type.',
      '"renamed.pdf.exe" is not a supported file type.',
    ]);
  });

  it('names a pasted clipboard image that has no file name', async () => {
    const { intake, added } = makeIntake();
    const bitmapFile = await drawn(4, 4, 'image/png', 'ignored.png');
    await acceptAttachments([new File([bitmapFile], '', { type: 'image/png' })], intake);
    expect(added.map((item) => item.name)).toEqual(['pasted-image.png']);
  });

  it('refuses more than 8 attachments with one message, counting the ones already pending', async () => {
    const { intake, added, state } = makeIntake();
    state.pending = [pending('p1.pdf', 10), pending('p2.pdf', 10)];
    const files = Array.from({ length: 8 }, (_, index) => new File(['x'], `f${index}.txt`));
    const result = await acceptAttachments(files, intake);
    expect(added).toHaveLength(MAX_ATTACHMENTS - 2);
    expect(result.messages).toEqual(['Only 8 attachments fit in one message.']);
  });

  it('refuses a file over 25 MB and a batch over 100 MB, each with its own file name', async () => {
    const { intake, added, state } = makeIntake();
    const big = new File([new Uint8Array(26 * 1024 * 1024)], 'cad.zip');
    let result = await acceptAttachments([big], intake);
    expect(result.messages).toEqual(['"cad.zip" is larger than 25 MB.']);

    state.pending = [pending('a.zip', 24 * 1024 * 1024), pending('b.zip', 24 * 1024 * 1024),
      pending('c.zip', 24 * 1024 * 1024), pending('d.zip', 24 * 1024 * 1024)];
    result = await acceptAttachments([new File([new Uint8Array(5 * 1024 * 1024)], 'e.zip'), new File(['x'], 'ok.txt')], intake);
    expect(result.messages).toEqual(['"e.zip" does not fit: the attachments of one message may total 100 MB.']);
    expect(added.map((item) => item.name)).toEqual(['ok.txt']);
  });

  it('rejects everything while AI control is off and decodes nothing', async () => {
    const { intake, added, state } = makeIntake();
    state.aiControl = false;
    const { deps, bitmaps } = trackedDeps();
    const result = await acceptAttachments([await drawn(10, 10, 'image/png', 'a.png'), new File(['x'], 'b.txt')], intake, deps);
    expect(result).toEqual({ added: 0, messages: [AI_CONTROL_OFF_MESSAGE] });
    expect(added).toEqual([]);
    expect(bitmaps).toEqual([]);
  });
});

describe('image preparation', () => {
  it('downscales a large PNG to 2048 px on the long edge and keeps it a PNG', async () => {
    const { intake, added } = makeIntake();
    const { deps } = trackedDeps();
    const result = await acceptAttachments([await drawn(3000, 1500, 'image/png', 'plant.png')], intake, deps);
    expect(result.messages).toEqual([]);
    expect(added).toHaveLength(1);
    expect(added[0]!.name).toBe('plant.png');
    expect(added[0]!.blob.type).toBe('image/png');
    expect(await dimensions(added[0]!.blob)).toEqual({ width: MAX_IMAGE_EDGE, height: 1024 });
    expect(added[0]!.size).toBe(added[0]!.blob.size);
  });

  it('turns any other large image into a JPEG and renames it to match', async () => {
    const { intake, added } = makeIntake();
    const { deps } = trackedDeps();
    await acceptAttachments([await drawn(1000, 4096, 'image/webp', 'tall.webp')], intake, deps);
    expect(added[0]!.name).toBe('tall.jpg');
    expect(added[0]!.blob.type).toBe('image/jpeg');
    expect(await dimensions(added[0]!.blob)).toEqual({ width: 500, height: MAX_IMAGE_EDGE });
  });

  it('passes an image within 2048 px through untouched', async () => {
    const { intake, added } = makeIntake();
    const { deps } = trackedDeps();
    const file = await drawn(640, 480, 'image/png', 'small.png');
    await acceptAttachments([file], intake, deps);
    expect(added[0]!.blob).toBe(file);
  });

  it('reads the size from the header for PNG, JPEG, WebP and GIF', async () => {
    const header = async (file: File) => readImageSize(new Uint8Array(await file.arrayBuffer()));
    expect(await header(await drawn(321, 123, 'image/png', 'a.png'))).toEqual({ width: 321, height: 123 });
    expect(await header(await drawn(321, 123, 'image/jpeg', 'a.jpg'))).toEqual({ width: 321, height: 123 });
    expect(await header(await drawn(321, 123, 'image/webp', 'a.webp'))).toEqual({ width: 321, height: 123 });
    const gif = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x40, 0x01, 0xf0, 0x00, 0, 0]);
    expect(readImageSize(gif)).toEqual({ width: 320, height: 240 });
    expect(readImageSize(new Uint8Array([1, 2, 3, 4]))).toBeNull();
  });

  it('refuses an image over 100 megapixels from its header, before any decoding', async () => {
    const real = new Uint8Array(await (await drawn(4, 4, 'image/png', 'a.png')).arrayBuffer());
    const view = new DataView(real.buffer);
    view.setUint32(16, 20000);
    view.setUint32(20, 10000);
    const { intake, added } = makeIntake();
    const { deps, bitmaps } = trackedDeps();
    const spy = vi.fn(deps.createImageBitmap);
    const result = await acceptAttachments([new File([real], 'huge.png', { type: 'image/png' })], intake, { ...deps, createImageBitmap: spy });
    expect(result.messages).toEqual(['"huge.png" is too large (20000 x 10000 pixels, at most 100 megapixels).']);
    expect(spy).not.toHaveBeenCalled();
    expect(bitmaps).toEqual([]);
    expect(added).toEqual([]);
  });

  it('reports a decode error with the file name and keeps going with the other files', async () => {
    const real = new Uint8Array(await (await drawn(16, 16, 'image/png', 'a.png')).arrayBuffer());
    const corrupt = new Uint8Array(real.length);
    corrupt.set(real.subarray(0, 33)); // signature + IHDR claim a 16 x 16 image, the data is zeros
    const { intake, added } = makeIntake();
    const { deps } = trackedDeps();
    const result = await acceptAttachments([
      new File([corrupt], 'broken.png', { type: 'image/png' }),
      new File(['PROGRAM main'], 'cell.st'),
    ], intake, deps);
    expect(result.messages).toEqual(['"broken.png" could not be decoded as an image.']);
    expect(added.map((item) => item.name)).toEqual(['cell.st']);
  });

  it('refuses a file with an image extension that has no readable image header', async () => {
    const { intake, added } = makeIntake();
    const result = await acceptAttachments([new File(['not an image'], 'fake.png')], intake, trackedDeps().deps);
    expect(result.messages).toEqual(['"fake.png" could not be read as an image.']);
    expect(added).toEqual([]);
  });
});

describe('bitmap release and conversation switch', () => {
  it('closes every decoded bitmap: after a resize, an unchanged image and a failed encode', async () => {
    const { intake } = makeIntake();
    const { deps, bitmaps } = trackedDeps();
    await acceptAttachments([await drawn(3000, 100, 'image/png', 'big.png'), await drawn(10, 10, 'image/png', 'small.png')], intake, deps);
    const failing = trackedDeps({ encode: async () => { throw new Error('encoder broke'); } });
    const result = await acceptAttachments([await drawn(3000, 100, 'image/png', 'fails.png')], intake, failing.deps);
    expect(result.messages).toEqual(['"fails.png" could not be resized.']);
    expect(bitmaps).toHaveLength(2);
    expect(bitmaps.every((record) => record.closed)).toBe(true);
    expect(failing.bitmaps.every((record) => record.closed)).toBe(true);
  });

  it('discards a resize that finishes after the conversation changed, and still closes its bitmap', async () => {
    const { intake, added, state } = makeIntake();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const { deps, bitmaps } = trackedDeps({
      encode: async (bitmap, width, height, type, quality) => {
        await gate;
        const canvas = new OffscreenCanvas(width, height);
        canvas.getContext('2d')!.drawImage(bitmap, 0, 0, width, height);
        return canvas.convertToBlob({ type, quality });
      },
    });
    const pendingResult = acceptAttachments([await drawn(3000, 1000, 'image/png', 'late.png')], intake, deps);
    await vi.waitFor(() => expect(bitmaps).toHaveLength(1));
    state.conversation = 'conversation-2'; // New session, session or workspace switch
    release();
    expect(await pendingResult).toEqual({ added: 0, messages: [] });
    expect(added).toEqual([]);
    expect(bitmaps[0]!.closed).toBe(true);
  });
});
