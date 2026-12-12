import fs from 'fs/promises';
import path from 'path';
import fetch from 'node-fetch';
import { parseStringPromise } from 'xml2js';
import { enrichAllBooks } from './enrich-genres.js';

const USER_ID = process.env.GOODREADS_USER_ID || '116793505';
const DATA_DIR = path.resolve('data');
const REQUEST_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
};

// Decode common HTML entities
function decodeHtmlEntities(str) {
  if (!str) return '';
  return String(str)
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(Number(dec)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

// Clean HTML tags and excessive whitespace from Goodreads descriptions
function cleanDescription(raw) {
  if (!raw) return '';
  const cleaned = decodeHtmlEntities(
    String(raw)
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, '')
  )
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned === '-' ? '' : cleaned;
}

// Upgrade Goodreads thumbnail URL to high-resolution
function upgradeCoverUrl(candidate) {
  if (!candidate || candidate.includes('nophoto')) {
    return '';
  }
  // If Goodreads image has downsizing token like ._SY75_. or ._SX98_., replace with large SY600
  if (/\._S[XY]\d+_\./i.test(candidate)) {
    return candidate.replace(/\._S[XY]\d+_\./i, '._SY600_.');
  }
  return candidate;
}

// Detect if string contains Arabic characters
function isArabic(text) {
  if (!text) return false;
  return /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]/.test(text);
}

async function fetchText(url) {
  const res = await fetch(url, { headers: REQUEST_HEADERS });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} for ${url}`);
  }
  return res.text();
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Load previously saved books to reuse cached metadata and preserve no-cover entries
async function loadExistingState() {
  const existingById = new Map();
  const existingOrder = [];

  for (const file of ['books.json', 'currently-reading.json', 'five-stars.json']) {
    try {
      const raw = await fs.readFile(path.join(DATA_DIR, file), 'utf-8');
      const list = JSON.parse(raw);
      if (Array.isArray(list)) {
        for (const item of list) {
          if (!item?.id) continue;
          const id = String(item.id);
          if (!existingById.has(id)) {
            existingById.set(id, item);
            if (file === 'books.json') existingOrder.push(id);
          }
        }
      }
    } catch {
      // Ignore missing or unreadable files on first run
    }
  }

  return { existingById, existingOrder };
}

// Unescape Goodreads widget JS response (`var widget_code = '...'`)
function extractWidgetHtml(jsText) {
  const match = jsText.match(/var\s+widget_code\s*=\s*'([\s\S]*?)'\s*(?:\r?\n|;)/);
  if (!match) return '';
  return match[1]
    .replace(/\\\//g, '/')
    .replace(/\\'/g, "'")
    .replace(/\\"/g, '"')
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t');
}

// Extract book ID from Goodreads cover image URL
function extractBookIdFromCover(coverUrl) {
  if (!coverUrl) return '';
  const m = coverUrl.match(/\/books\/\d+[lmsi]?\/(\d+)/i);
  return m ? m[1] : '';
}

// Fetch shelf items from Goodreads public grid_widget (returns up to 200 covered books per query)
async function fetchGridWidget(shelfName, sort = 'date_added', order = 'd') {
  const url = `https://www.goodreads.com/review/grid_widget/${USER_ID}?num_books=200&order=${order}&shelf=${encodeURIComponent(shelfName)}&sort=${sort}&widget_id=1`;
  const jsText = await fetchText(url);
  const html = extractWidgetHtml(jsText);
  if (!html) return [];

  const items = [];
  const blockRegex = /<div class="gr_grid_book_container">([\s\S]*?)<\/div>/g;
  let match;
  while ((match = blockRegex.exec(html)) !== null) {
    const block = match[1];
    const titleMatch = block.match(/title="([^"]*)"/) || block.match(/alt="([^"]*)"/);
    const reviewMatch = block.match(/href="https?:\/\/www\.goodreads\.com\/review\/show\/(\d+)/);
    const imgMatch = block.match(/src="([^"]*)"/);

    const rawCover = imgMatch ? imgMatch[1] : '';
    const bookId = extractBookIdFromCover(rawCover);
    if (!bookId) continue;

    items.push({
      id: bookId,
      title: decodeHtmlEntities(titleMatch ? titleMatch[1] : '').trim(),
      coverUrl: upgradeCoverUrl(rawCover),
      reviewId: reviewMatch ? reviewMatch[1] : ''
    });
  }

  return items;
}

// Fetch public profile page for shelf counts and currently-reading details
async function fetchUserProfile() {
  const url = `https://www.goodreads.com/user/show/${USER_ID}`;
  const html = await fetchText(url);

  // Extract shelf counts
  const shelfCounts = {};
  const shelfRegex = /href="[^"]*\?shelf=([^"&]+)"[^>]*>[\s\S]*?\((\d+)\)/g;
  let shelfMatch;
  while ((shelfMatch = shelfRegex.exec(html)) !== null) {
    shelfCounts[shelfMatch[1]] = parseInt(shelfMatch[2], 10);
  }

  // Extract currently-reading books from #currentlyReadingReviews
  const currentlyReading = [];
  const crStart = html.indexOf('id="currentlyReadingReviews"');
  if (crStart !== -1) {
    const crEnd = html.indexOf('<div id=\'lazy_loadable_view\'', crStart);
    const crSection = html.slice(crStart, crEnd !== -1 ? crEnd : crStart + 25000);
    const blocks = crSection.split('<div class="Updates');
    for (const block of blocks.slice(1)) {
      const bookIdMatch = block.match(/href="\/book\/show\/(\d+)/);
      if (!bookIdMatch) continue;
      const id = bookIdMatch[1];
      const titleMatch = block.match(/class="bookTitle"[^>]*>([^<]+)</);
      const authorMatch = block.match(/class="authorName"[^>]*>([^<]+)</);
      const imgMatch = block.match(/<img[^>]*src="([^"]+)"/);
      const tsMatch = block.match(/class="updatedTimestamp"[^>]*>([^<]+)</);

      currentlyReading.push({
        id,
        title: decodeHtmlEntities(titleMatch ? titleMatch[1] : '').trim(),
        author: decodeHtmlEntities(authorMatch ? authorMatch[1] : '').trim(),
        coverUrl: upgradeCoverUrl(imgMatch ? imgMatch[1] : ''),
        dateAdded: tsMatch ? tsMatch[1].trim() : ''
      });
    }
  }

  return { shelfCounts, currentlyReading };
}

// Fetch latest 10 read books with exact star ratings from custom_widget
async function fetchCustomWidgetRatings() {
  const url = `https://www.goodreads.com/review/custom_widget/${USER_ID}?num_books=100&order=d&shelf=read&show_author=1&show_cover=1&show_rating=1&show_title=1&sort=date_added&widget_id=1`;
  const jsText = await fetchText(url);
  const html = extractWidgetHtml(jsText);
  const ratings = new Map();
  if (!html) return ratings;

  const blocks = html.split('<div class="gr_custom_each_container_1">');
  for (const block of blocks.slice(1)) {
    const imgMatch = block.match(/<img[^>]*src="([^"]+)"/);
    const bookId = extractBookIdFromCover(imgMatch ? imgMatch[1] : '');
    if (!bookId) continue;

    const activeStars = (block.match(/gr_flat_red_star_active\.png/g) || []).length;
    ratings.set(bookId, activeStars);
  }
  return ratings;
}

// Fetch recent profile activity updates (ratings and newly read books, including no-cover books)
async function fetchRecentUpdates() {
  const url = `https://www.goodreads.com/user/delayable_user_show/${USER_ID}?csm_scope=delayable_user_show&skip_cache=false`;
  const html = await fetchText(url);

  const recentRatings = new Map();
  const recentReadBooks = [];
  const rows = html.split("<tr class='update'");

  for (const row of rows.slice(1)) {
    const action = (row.match(/<div class='updateAction'>([\s\S]*?)<\/div>/)?.[1] || '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const bookId = row.match(/href="\/book\/show\/(\d+)/)?.[1];
    if (!bookId) continue;

    const title = decodeHtmlEntities(row.match(/class="bookTitle"[^>]*>([^<]+)</)?.[1] || '').trim();
    const author = decodeHtmlEntities(row.match(/class="authorName"[^>]*>([^<]+)</)?.[1] || '').trim();
    const imgSrc = row.match(/<img[^>]*src="([^"]+)"/)?.[1] || '';
    const ts = row.match(/data-timestamp='([^']+)'/)?.[1] || '';
    const stars = (row.match(/staticStar p10/g) || []).length;

    if (stars > 0 && !recentRatings.has(bookId)) {
      recentRatings.set(bookId, stars);
    }

    if (action.includes('has read') || action.includes('rated a book')) {
      recentReadBooks.push({
        id: bookId,
        title,
        author,
        coverUrl: upgradeCoverUrl(imgSrc),
        dateAdded: ts
      });
    }
  }

  return { recentRatings, recentReadBooks };
}

// Fetch user's rating distribution counts (5 down to 1 stars)
async function fetchRatingDistribution() {
  const url = `https://www.goodreads.com/user/rating_distribution/${USER_ID}`;
  const raw = await fetchText(url);
  const { body = '' } = JSON.parse(raw);

  const counts = { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 };
  const rowRegex = /<th[^>]*>\s*([1-5])&nbsp;[\s\S]*?title="(\d+)\s+ratings?"/g;
  let match;
  while ((match = rowRegex.exec(body)) !== null) {
    counts[parseInt(match[1], 10)] = parseInt(match[2], 10);
  }
  return counts;
}

// Fetch full book metadata from Goodreads public book page (__NEXT_DATA__)
async function fetchBookDetails(bookId) {
  const url = `https://www.goodreads.com/book/show/${bookId}`;
  const html = await fetchText(url);
  const nextDataMatch = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
  if (!nextDataMatch) {
    throw new Error(`Missing __NEXT_DATA__ for book ${bookId}`);
  }

  const json = JSON.parse(nextDataMatch[1]);
  const apollo = json?.props?.pageProps?.apolloState || {};
  const rootQuery = apollo.ROOT_QUERY || {};
  const bookRef = Object.values(rootQuery).find(v => v?.__ref?.startsWith('Book:'))?.__ref;
  const book = (bookRef && apollo[bookRef]) ||
    Object.values(apollo).find(v => v?.__typename === 'Book' && String(v.legacyId) === String(bookId));

  if (!book) {
    throw new Error(`Book entity not found in __NEXT_DATA__ for ${bookId}`);
  }

  const work = book.work?.__ref ? apollo[book.work.__ref] : Object.values(apollo).find(v => v?.__typename === 'Work');
  const authorNode = book.primaryContributorEdge?.node?.__ref ? apollo[book.primaryContributorEdge.node.__ref] : null;

  const title = (book.titleComplete || book.title || '').trim();
  const author = (authorNode?.name || '').trim();
  const averageRating = Number(work?.stats?.averageRating || 0);
  const coverUrl = upgradeCoverUrl(book.imageUrl || '');
  const rawDesc = book['description({"stripped":true})'] ?? book.description ?? '';
  const description = cleanDescription(rawDesc);
  const pages = parseInt(book.details?.numPages || '0', 10) || 0;

  const pubMs = work?.details?.publicationTime ?? book.details?.publicationTime;
  const publishedYear = typeof pubMs === 'number' && Number.isFinite(pubMs)
    ? String(new Date(pubMs).getUTCFullYear())
    : '';

  return {
    id: String(bookId),
    title,
    author,
    averageRating,
    coverUrl,
    description,
    pages,
    publishedYear,
    goodreadsUrl: `https://www.goodreads.com/book/show/${bookId}`,
    isArabic: isArabic(title) || isArabic(author)
  };
}

// Resolve star ratings by combining direct recent ratings, rating_distribution buckets, and cached ratings
function resolveReadRatings({
  ratingDesc,
  ratingAsc,
  ratingCounts,
  totalReadCount,
  noCoverBooks,
  directRatings,
  existingById
}) {
  const resolved = new Map();

  // Count no-cover books per rating bucket so covered grid_widget offsets align accurately
  const noCoverCounts = { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  for (const b of noCoverBooks) {
    const r = directRatings.has(b.id) ? directRatings.get(b.id) : (b.rating || 0);
    if (r >= 0 && r <= 5) noCoverCounts[r]++;
  }

  const totalRated = ratingCounts[5] + ratingCounts[4] + ratingCounts[3] + ratingCounts[2] + ratingCounts[1];
  const totalUnrated = totalReadCount > totalRated ? totalReadCount - totalRated : 0;

  const cov = {
    5: Math.max(0, ratingCounts[5] - noCoverCounts[5]),
    4: Math.max(0, ratingCounts[4] - noCoverCounts[4]),
    3: Math.max(0, ratingCounts[3] - noCoverCounts[3]),
    2: Math.max(0, ratingCounts[2] - noCoverCounts[2]),
    1: Math.max(0, ratingCounts[1] - noCoverCounts[1]),
    0: Math.max(0, totalUnrated - noCoverCounts[0])
  };

  // Assign from descending rating order (top-down: 5 -> 4 -> 3 -> 2 -> 1 -> 0)
  const descBuckets = [
    { rating: 5, count: cov[5] },
    { rating: 4, count: cov[4] },
    { rating: 3, count: cov[3] },
    { rating: 2, count: cov[2] },
    { rating: 1, count: cov[1] },
    { rating: 0, count: cov[0] }
  ];
  let idx = 0;
  for (const bucket of descBuckets) {
    for (let i = 0; i < bucket.count && idx < ratingDesc.length; i++, idx++) {
      resolved.set(ratingDesc[idx].id, bucket.rating);
    }
  }

  // Assign/overwrite bottom-up from ascending order (0 -> 1 -> 2 -> 3) for books beyond top 200
  const ascBuckets = [
    { rating: 0, count: cov[0] },
    { rating: 1, count: cov[1] },
    { rating: 2, count: cov[2] },
    { rating: 3, count: cov[3] }
  ];
  let ascIdx = 0;
  for (const bucket of ascBuckets) {
    for (let i = 0; i < bucket.count && ascIdx < ratingAsc.length; i++, ascIdx++) {
      const id = ratingAsc[ascIdx].id;
      if (!resolved.has(id) || bucket.rating <= 2) {
        resolved.set(id, bucket.rating);
      }
    }
  }

  // Fallback to cached ratings for any unmapped IDs, then override with exact direct ratings
  for (const [id, existing] of existingById.entries()) {
    if (!resolved.has(id) && typeof existing.rating === 'number') {
      resolved.set(id, existing.rating);
    }
  }
  for (const [id, stars] of directRatings.entries()) {
    resolved.set(id, stars);
  }

  return resolved;
}

// Build complete book record, hydrating from Goodreads book page only when needed
async function buildBookRecord(seed, { shelves, rating, existingById, hydratedRef }) {
  const existing = existingById.get(seed.id);
  const needsHydration =
    !existing ||
    !existing.title ||
    !existing.author ||
    existing.averageRating === undefined ||
    existing.pages === undefined;

  let details = existing ? { ...existing } : null;
  if (needsHydration) {
    try {
      if (hydratedRef.count > 0) await sleep(200);
      details = await fetchBookDetails(seed.id);
      hydratedRef.count++;
    } catch (err) {
      console.warn(`Could not fetch book details for ${seed.id}: ${err.message}`);
      details = details || {};
    }
  }

  const title = details.title || seed.title || '';
  const author = details.author || seed.author || '';
  const coverUrl = seed.coverUrl || details.coverUrl || '';

  return {
    id: String(seed.id),
    title,
    author,
    rating: typeof rating === 'number' ? rating : (existing?.rating || 0),
    averageRating: details.averageRating || 0,
    coverUrl,
    dateAdded: existing?.dateAdded || seed.dateAdded || new Date().toUTCString(),
    dateRead: existing?.dateRead || null,
    shelves,
    description: details.description || '',
    pages: details.pages || 0,
    publishedYear: details.publishedYear || '',
    goodreadsUrl: `https://www.goodreads.com/book/show/${seed.id}`,
    isArabic: isArabic(title) || isArabic(author)
  };
}

async function main() {
  await fs.mkdir(DATA_DIR, { recursive: true });

  try {
    const { existingById, existingOrder } = await loadExistingState();
    const hydratedRef = { count: 0 };

    // 1. Fetch profile & currently-reading
    console.log('Fetching Goodreads profile & currently-reading...');
    const profile = await fetchUserProfile();
    let crSeeds = profile.currentlyReading;
    try {
      const crWidget = await fetchGridWidget('currently-reading', 'date_added', 'd');
      const seenCr = new Set(crSeeds.map(b => b.id));
      for (const item of crWidget) {
        if (!seenCr.has(item.id)) {
          crSeeds.push(item);
          seenCr.add(item.id);
        }
      }
    } catch (err) {
      console.warn('Could not fetch currently-reading widget:', err.message);
    }

    const currentlyReading = [];
    for (const seed of crSeeds) {
      currentlyReading.push(
        await buildBookRecord(seed, {
          shelves: ['currently-reading'],
          rating: 0,
          existingById,
          hydratedRef
        })
      );
    }

    await fs.writeFile(
      path.join(DATA_DIR, 'currently-reading.json'),
      JSON.stringify(currentlyReading, null, 2),
      'utf-8'
    );
    console.log(`Saved currently-reading.json (${currentlyReading.length} books)`);

    // 2. Fetch read & to-read shelves from Goodreads public widgets
    console.log('Fetching Goodreads shelves via public widgets...');
    const currentlyReadingIds = new Set(currentlyReading.map(b => b.id));

    const [
      readDateDesc,
      readDateAsc,
      readRatingDesc,
      readRatingAsc,
      toReadList,
      customRatings,
      recentUpdates,
      ratingCounts
    ] = await Promise.all([
      fetchGridWidget('read', 'date_added', 'd'),
      fetchGridWidget('read', 'date_added', 'a'),
      fetchGridWidget('read', 'rating', 'd'),
      fetchGridWidget('read', 'rating', 'a'),
      fetchGridWidget('to-read', 'date_added', 'd'),
      fetchCustomWidgetRatings().catch(() => new Map()),
      fetchRecentUpdates().catch(() => ({ recentRatings: new Map(), recentReadBooks: [] })),
      fetchRatingDistribution().catch(() => ({ 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 }))
    ]);

    const readMap = new Map();
    for (const list of [readDateDesc, readRatingDesc, readRatingAsc, readDateAsc]) {
      for (const item of list) {
        if (!readMap.has(item.id)) readMap.set(item.id, item);
      }
    }

    // If shelf exceeds 200 items and still missing covered books, query extra sort keys
    const expectedRead = profile.shelfCounts.read || 0;
    const noCoverExisting = [...existingById.values()].filter(
      b => !b.coverUrl && !currentlyReadingIds.has(b.id) && !(b.shelves || []).includes('to-read')
    );
    if (expectedRead > readMap.size + noCoverExisting.length && readDateDesc.length >= 190) {
      for (const sortKey of ['title', 'author', 'num_pages']) {
        for (const order of ['d', 'a']) {
          const extra = await fetchGridWidget('read', sortKey, order);
          for (const item of extra) {
            if (!readMap.has(item.id)) readMap.set(item.id, item);
          }
        }
      }
    }

    // Include any recent no-cover read books from Recent Updates
    for (const item of recentUpdates.recentReadBooks) {
      if (!currentlyReadingIds.has(item.id) && !readMap.has(item.id)) {
        readMap.set(item.id, item);
      }
    }

    // Preserve older no-cover books from local archive (grid_widget omits nophoto items)
    for (const item of noCoverExisting) {
      if (!readMap.has(item.id)) {
        readMap.set(item.id, item);
      }
    }

    // Combine direct star ratings (custom_widget + Recent Updates)
    const directRatings = new Map(recentUpdates.recentRatings);
    for (const [id, stars] of customRatings.entries()) {
      directRatings.set(id, stars);
    }

    const noCoverReadBooks = [...readMap.values()]
      .filter(b => !b.coverUrl)
      .map(b => existingById.get(b.id) || b);

    const resolvedRatings = resolveReadRatings({
      ratingDesc: readRatingDesc,
      ratingAsc: readRatingAsc,
      ratingCounts,
      totalReadCount: expectedRead || readMap.size,
      noCoverBooks: noCoverReadBooks,
      directRatings,
      existingById
    });

    // Order books newest-first: date_added desc first, then remaining by prior archive order
    const orderedSeeds = [];
    const addedIds = new Set();
    const pushSeed = (seed, shelves) => {
      if (!seed || addedIds.has(seed.id) || currentlyReadingIds.has(seed.id)) return;
      addedIds.add(seed.id);
      orderedSeeds.push({ seed, shelves });
    };

    for (const item of readDateDesc) {
      pushSeed(readMap.get(item.id) || item, []);
    }
    for (const item of recentUpdates.recentReadBooks) {
      if (readMap.has(item.id)) pushSeed(readMap.get(item.id), []);
    }
    for (const id of existingOrder) {
      if (readMap.has(id)) {
        pushSeed(readMap.get(id), []);
      } else {
        const toReadMatch = toReadList.find(t => t.id === id);
        if (toReadMatch) pushSeed(toReadMatch, ['to-read']);
      }
    }
    for (const item of readMap.values()) {
      pushSeed(item, []);
    }
    for (const item of toReadList) {
      pushSeed(item, ['to-read']);
    }

    const completedBooks = [];
    for (const { seed, shelves } of orderedSeeds) {
      const rating = shelves.includes('to-read')
        ? (directRatings.get(seed.id) || 0)
        : (resolvedRatings.get(seed.id) ?? 0);

      completedBooks.push(
        await buildBookRecord(seed, {
          shelves,
          rating,
          existingById,
          hydratedRef
        })
      );
    }

    await fs.writeFile(
      path.join(DATA_DIR, 'books.json'),
      JSON.stringify(completedBooks, null, 2),
      'utf-8'
    );
    console.log(
      `Saved books.json (${completedBooks.length} books, hydrated ${hydratedRef.count} from Goodreads, excluded ${currentlyReading.length} currently reading)`
    );

    // 3. Extract all 5-star books with cover images
    const fiveStars = completedBooks.filter(b => b.rating === 5 && b.coverUrl);
    await fs.writeFile(
      path.join(DATA_DIR, 'five-stars.json'),
      JSON.stringify(fiveStars, null, 2),
      'utf-8'
    );
    console.log(`Saved five-stars.json (${fiveStars.length} books)`);

    // 4. Enrich all books with genres and literary classifications
    console.log('Enriching books with genres...');
    try {
      await enrichAllBooks({ fetchOnline: true });
    } catch (genreErr) {
      console.warn('Genre enrichment warning:', genreErr.message);
    }

    // 5. Fetch YouTube Videos via public channel RSS (long-form only)
    console.log('Fetching YouTube videos (long-form only)...');
    try {
      const ytChannelId = 'UCoSrFnmXLkBuSAQLRNmsAsA';
      const ytRes = await fetch(`https://www.youtube.com/feeds/videos.xml?channel_id=${ytChannelId}`);
      if (ytRes.ok) {
        const ytXml = await ytRes.text();
        const ytData = await parseStringPromise(ytXml);
        const entries = ytData?.feed?.entry || [];
        const longFormVideos = [];

        for (const e of entries) {
          const id = e['yt:videoId']?.[0] || '';
          if (!id) continue;

          // Check if video is a Short: YouTube returns 200 for Shorts, 303 for regular videos
          try {
            const checkRes = await fetch(`https://www.youtube.com/shorts/${id}`, {
              method: 'HEAD',
              redirect: 'manual'
            });
            if (checkRes.status === 200) {
              continue;
            }
          } catch {
            // If check fails, keep video
          }

          const title = e.title?.[0] || '';
          const views = parseInt(
            e['media:group']?.[0]?.['media:community']?.[0]?.['media:statistics']?.[0]?.$.views || '0',
            10
          );
          const thumbnail = e['media:group']?.[0]?.['media:thumbnail']?.[0]?.$.url || '';

          longFormVideos.push({
            id,
            title,
            url: `https://www.youtube.com/watch?v=${id}`,
            published: e.published?.[0] || '',
            views,
            thumbnail
          });
        }

        longFormVideos.sort((a, b) => b.views - a.views);

        await fs.writeFile(
          path.join(DATA_DIR, 'youtube.json'),
          JSON.stringify(longFormVideos, null, 2),
          'utf-8'
        );
        console.log(`Saved youtube.json (${longFormVideos.length} long-form videos)`);
      }
    } catch (ytErr) {
      console.warn('Could not fetch YouTube videos, keeping existing data:', ytErr.message);
    }

    console.log('Goodreads & YouTube sync complete!');
  } catch (error) {
    console.error('Error during Goodreads sync:', error);
    process.exit(1);
  }
}

main();
