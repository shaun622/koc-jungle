import { shareImageBlob, type ShareResult } from '@/lib/share';
import { finalResults } from '@/logic/finalResults';
import type { EventState } from '@/types/domain';
import still from '@/assets/finals/still.webp';

async function loadPoster() {
  const image = new Image();
  image.src = still;
  try {
    await image.decode();
    return image;
  } catch {
    return null;
  }
}

/** Draw only when sharing. No DOM snapshot, animation or CSS color parser. */
export async function resultsImage(event: EventState): Promise<Blob> {
  const rows = finalResults(event);
  if (!rows.length) throw new Error('No results recorded');
  const canvas = document.createElement('canvas');
  const width = canvas.width = 1080;
  const height = canvas.height = 824 + rows.length * 84;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Image export unavailable');
  const cream = '#f3faeb', secondary = '#c4d6c9', gold = '#ffda76', green = '#0b211b';
  const text = (value: string | number, x: number, y: number, size: number, color: string,
    max: number, align: CanvasTextAlign = 'left', weight = 700) => {
    ctx.fillStyle = color;
    ctx.textAlign = align;
    ctx.textBaseline = 'middle';
    ctx.font = weight + ' ' + size + 'px Arial, sans-serif';
    ctx.fillText(String(value), x, y, max);
  };
  ctx.fillStyle = green;
  ctx.fillRect(0, 0, width, height);
  text(event.name, 540, 54, 38, cream, 980, 'center');
  text('CHAMPIONS', 540, 114, 26, gold, 980, 'center');
  text(rows[0].label, 540, 175, 68, cream, 1000, 'center', 900);
  const poster = await loadPoster();
  const podium = [rows[1], rows[0], rows[2]].filter(Boolean);
  if (poster) {
    const w = podium.length === 3 ? 1 : podium.length === 2 ? .66 : .32;
    ctx.drawImage(poster, podium.length === 1 ? poster.width * .34 : 0, 0,
      poster.width * w, poster.height, width * (1 - w) / 2, 223, width * w, 396);
  }
  podium.forEach((row, i) => {
    const x = 540 + (i - (podium.length - 1) / 2) * 345;
    if (!poster) text(row.place, x, 430, 160, gold, 300, 'center');
    text(row.players, x, 652, 30, cream, 324, 'center');
    text(row.total + ' pts', x, 687, 26, gold, 300, 'center');
  });
  const columns = (a: string, b: string, c: string, y: number, color: string, size: number) => {
    text(a, 748, y, size, color, 110, 'center');
    text(b, 888, y, size, color, 110, 'center');
    text(c, 1025, y, size, color, 95, 'right');
  };
  text('FINAL STANDINGS', 47, 750, 25, secondary, 570);
  columns('W–L', '+/−', 'PTS', 750, secondary, 24);
  rows.forEach((row, index) => {
    const y = 784 + index * 84;
    ctx.fillStyle = index === 0 ? gold : index % 2 ? '#19382d' : '#122b23';
    ctx.fillRect(24, y, width - 48, 82);
    const color = index === 0 ? green : cream;
    text(row.place, 68, y + 42, 31, color, 61, 'center');
    const alias = row.label !== row.players;
    text(row.label, 123, y + (alias ? 27 : 42), 32, color, 544);
    if (alias) text(row.players, 123, y + 60, 24, color, 544, 'left', 500);
    columns(row.wins + '–' + row.losses, row.difference, String(row.total), y + 42, color, 32);
  });
  return new Promise((resolve, reject) => canvas.toBlob(blob =>
    blob ? resolve(blob) : reject(new Error('Could not encode PNG')), 'image/png'));
}

export async function shareResults(event: EventState): Promise<ShareResult> {
  try {
    const image = await resultsImage(event);
    return await shareImageBlob(image, {
      filename: 'padel-' + event.name.replace(/[^a-z0-9-_]+/gi, '-').slice(0, 80) + '-podium.png',
      title: event.name + ' results',
      text: 'Final standings',
    });
  } catch {
    return { ok: false, error: 'Could not create the results image. Try again or open Full standings.' };
  }
}
