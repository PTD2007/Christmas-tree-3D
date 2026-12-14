import { SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY } from '../config/supabase.js';
import { normalizeImageFile } from './PhotoStore.js';

export const MAX_SHARE_PHOTOS = 25;
const IDENTITY_KEY = 'galaxy_tree_share_identity';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const key = /^[a-f0-9]{64}$/;
const hex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
const secret = () => hex(crypto.getRandomValues(new Uint8Array(32)));
const digest = async (bytes) => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));

function stored(storage, name) {
  try {
    return JSON.parse(storage.getItem(name));
  } catch {
    return null;
  }
}

function save(storage, name, value) {
  try {
    storage.setItem(name, JSON.stringify(value));
  } catch {
    throw new Error('Trình duyệt không thể lưu thông tin chia sẻ. Hãy cho phép lưu trữ cục bộ rồi thử lại');
  }
}

export function treeShareIdentity(storage = localStorage) {
  const value = stored(storage, IDENTITY_KEY);
  return uuid.test(value?.browserId) && key.test(value?.browserKey) ? value : null;
}

export async function requestTreeShare(input) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45_000);
  try {
    const response = await fetch(SUPABASE_URL + '/functions/v1/tree-share', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: SUPABASE_PUBLISHABLE_KEY },
      body: JSON.stringify({ protocolVersion: 1, ...input }),
      signal: controller.signal,
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || 'Dịch vụ chia sẻ tạm thời không khả dụng. Hãy thử lại sau');
    return result;
  } catch (error) {
    if (controller.signal.aborted) throw new Error('Yêu cầu chia sẻ đã hết thời gian. Hãy thử lại');
    if (error instanceof TypeError) throw new Error('Không thể kết nối dịch vụ chia sẻ. Hãy kiểm tra mạng');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export function treeShareUrl(shareId, address = location.href) {
  const url = new URL(address);
  url.search = '';
  url.hash = '';
  if (shareId) url.searchParams.set('s', shareId);
  return url.href;
}

export async function readTreeShare(shareId, { request = requestTreeShare } = {}) {
  if (!uuid.test(shareId)) throw new Error('Liên kết chia sẻ không hợp lệ. Hãy quét toàn bộ mã QR');
  const { snapshot } = await request({ action: 'read', shareId });
  if (!Array.isArray(snapshot?.photos) || snapshot.photos.some((photo) => !photo.url)) {
    throw new Error('Ảnh trong lượt chia sẻ này tạm thời không thể đọc');
  }
  return snapshot;
}

async function compressTreePhoto(url) {
  const source = await (await fetch(url)).blob();
  const { dataUrl } = await normalizeImageFile(source, {
    maxSide: 900, quality: 0.7, maxBytes: 300 * 1024,
  });
  return dataUrl;
}

export async function createTreeShare({ greeting, blessing, themeId, photos = [] }, {
  storage = localStorage,
  compress = compressTreePhoto,
  request = requestTreeShare,
  onProgress = () => {},
} = {}) {
  if (!Array.isArray(photos) || photos.length > MAX_SHARE_PHOTOS) {
    throw new Error(`Chỉ được chọn tối đa ${MAX_SHARE_PHOTOS} ảnh`);
  }
  const manifest = { greeting, blessing, themeId, photos: [], files: [] };
  const images = new Map();
  for (const [index, url] of photos.entries()) {
    onProgress('Đang xử lý ảnh ' + (index + 1) + ' / ' + photos.length + '…');
    const dataUrl = await compress(url);
    const bytes = Uint8Array.from(atob(dataUrl.split(',')[1]), (char) => char.charCodeAt(0));
    const sha256 = await digest(bytes);
    let image = images.get(sha256);
    if (!image) {
      const file = { fileId: 'photo-' + (images.size + 1), bytes: bytes.length, sha256 };
      image = { file, dataUrl };
      images.set(sha256, image);
      manifest.files.push(file);
    }
    manifest.photos.push({ fileId: image.file.fileId });
  }

  let identity = treeShareIdentity(storage);
  if (!identity) {
    identity = { browserId: crypto.randomUUID(), browserKey: secret() };
    save(storage, IDENTITY_KEY, identity);
  }
  const manifestHash = await digest(new TextEncoder().encode(JSON.stringify(manifest)));
  const draftKey = 'galaxy_tree_share_pending:' + identity.browserId + ':' + manifestHash;
  let draft = stored(storage, draftKey);
  if (!uuid.test(draft?.shareId) || !key.test(draft?.managementKey)) {
    draft = { shareId: crypto.randomUUID(), managementKey: secret() };
    save(storage, draftKey, draft);
  }
  const auth = { ...identity, ...draft };

  try {
    onProgress('Đang kiểm tra dung lượng đám mây…');
    const { uploadedIds } = await request({ action: 'begin', ...auth, manifest });
    const uploaded = new Set(uploadedIds);
    for (const { file, dataUrl } of images.values()) {
      if (uploaded.has(file.fileId)) continue;
      onProgress('Đang tải ảnh lên ' + (uploaded.size + 1) + ' / ' + images.size + '…');
      await request({ action: 'upload', ...auth, fileId: file.fileId, dataUrl });
      uploaded.add(file.fileId);
    }
    onProgress('Đang đăng cây thông Noel…');
    const { shareId } = await request({ action: 'finish', ...auth });
    storage.removeItem(draftKey);
    return shareId;
  } catch (error) {
    if (['Phiên tải lên đã đóng', 'Liên kết chia sẻ này đã hết hạn. Hãy chia sẻ lại'].includes(error.message)) {
      storage.removeItem(draftKey);
    }
    throw error;
  }
}
