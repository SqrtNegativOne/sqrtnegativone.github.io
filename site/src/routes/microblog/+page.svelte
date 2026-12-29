<script lang="ts">
  import { onMount } from 'svelte';
  import { SvelteSet, SvelteURLSearchParams } from 'svelte/reactivity';
  import Seo from '$shared/components/Seo.svelte';

  interface BskyAuthor {
    did: string;
    handle: string;
    displayName?: string;
    avatar?: string;
  }

  interface BskyImage {
    thumb: string;
    fullsize: string;
    alt?: string;
    aspectRatio?: { width: number; height: number };
  }

  interface BskyExternal {
    uri: string;
    title: string;
    description: string;
    thumb?: string;
  }

  interface BskyQuotedRecord {
    $type?: string;
    uri?: string;
    author?: BskyAuthor;
    value?: {
      text?: string;
      createdAt?: string;
    };
    record?: BskyQuotedRecord;
  }

  interface BskyEmbed {
    $type: string;
    images?: BskyImage[];
    external?: BskyExternal;
    media?: {
      $type?: string;
      images?: BskyImage[];
      external?: BskyExternal;
    };
    record?: BskyQuotedRecord;
  }

  interface BskyPostRecord {
    $type: string;
    text: string;
    createdAt: string;
  }

  interface BskyPost {
    uri: string;
    cid: string;
    author: BskyAuthor;
    record: BskyPostRecord;
    embed?: BskyEmbed;
    replyCount?: number;
    repostCount?: number;
    likeCount?: number;
    quoteCount?: number;
    indexedAt: string;
  }

  interface BskyFeedItem {
    post: BskyPost;
    reply?: {
      root: BskyPost;
      parent: BskyPost;
    };
    reason?: {
      $type: string;
      by?: BskyAuthor;
      indexedAt?: string;
    };
  }

  type FilterMode = 'all' | 'mine' | 'originals' | 'replies' | 'media';
  type SortMode = 'engagement' | 'recent';

  const BSKY_HANDLE = 'sqrt.fyi';
  const BSKY_API_URL = 'https://public.api.bsky.app/xrpc/app.bsky.feed.getAuthorFeed';

  let feedItems = $state<BskyFeedItem[]>([]);
  let cursor = $state<string | undefined>(undefined);
  let hasMore = $state(true);
  let isLoading = $state(true);
  let isLoadingMore = $state(false);
  let isFetchingAll = $state(false);
  let errorMessage = $state<string | null>(null);
  let activeFilter = $state<FilterMode>('all');
  let sortMode = $state<SortMode>('engagement');
  let selectedImage = $state<{ src: string; alt: string } | null>(null);
  let colCount = $state(3);

  function computeColCount(width: number): number {
    if (width < 640) return 1;
    if (width < 960) return 2;
    if (width < 1360) return 3;
    return 4;
  }

  function itemKey(item: BskyFeedItem): string {
    return `${item.post.uri}::${item.reason?.indexedAt ?? item.post.indexedAt}`;
  }

  function mergeItems(existing: BskyFeedItem[], incoming: BskyFeedItem[]): BskyFeedItem[] {
    const seen = new SvelteSet(existing.map(itemKey));
    const next = [...existing];
    for (const item of incoming) {
      const key = itemKey(item);
      if (!seen.has(key)) {
        seen.add(key);
        next.push(item);
      }
    }
    return next;
  }

  async function fetchFeed(nextCursor?: string): Promise<{ items: BskyFeedItem[]; nextCursor?: string }> {
    const params = new SvelteURLSearchParams({
      actor: BSKY_HANDLE,
      limit: '100'
    });
    if (nextCursor) {
      params.append('cursor', nextCursor);
    }

    const res = await fetch(`${BSKY_API_URL}?${params.toString()}`);
    if (!res.ok) {
      throw new Error(`Failed to load posts (Status: ${res.status})`);
    }

    const data = (await res.json()) as { feed?: BskyFeedItem[]; cursor?: string };
    return {
      items: data.feed || [],
      nextCursor: data.cursor
    };
  }

  async function loadInitial() {
    isLoading = true;
    errorMessage = null;
    try {
      const data = await fetchFeed();
      feedItems = mergeItems([], data.items);
      cursor = data.nextCursor;
      hasMore = !!data.nextCursor;
    } catch (err: unknown) {
      console.error(err);
      errorMessage = err instanceof Error ? err.message : 'Could not load posts from Bluesky.';
    } finally {
      isLoading = false;
    }
  }

  async function loadMore() {
    if (isLoadingMore || !cursor) return;
    isLoadingMore = true;
    try {
      const data = await fetchFeed(cursor);
      feedItems = mergeItems(feedItems, data.items);
      cursor = data.nextCursor;
      hasMore = !!data.nextCursor;
    } catch (err: unknown) {
      console.error(err);
      errorMessage = err instanceof Error ? err.message : 'Could not fetch more posts.';
    } finally {
      isLoadingMore = false;
    }
  }

  async function loadAllPosts() {
    if (isFetchingAll || !hasMore) return;
    isFetchingAll = true;
    while (cursor && hasMore) {
      try {
        const data = await fetchFeed(cursor);
        feedItems = mergeItems(feedItems, data.items);
        cursor = data.nextCursor;
        hasMore = !!data.nextCursor;
      } catch (err) {
        console.error('Error fetching remaining posts:', err);
        break;
      }
    }
    isFetchingAll = false;
  }

  function getPostImages(post: BskyPost): BskyImage[] {
    if (post.embed?.images?.length) return post.embed.images;
    if (post.embed?.media?.images?.length) return post.embed.media.images;
    return [];
  }

  function getPostExternal(post: BskyPost): BskyExternal | undefined {
    return post.embed?.external ?? post.embed?.media?.external;
  }

  function getQuotedRecord(post: BskyPost): { author: BskyAuthor; text: string; uri?: string } | null {
    const raw = post.embed?.record?.record ?? post.embed?.record;
    if (!raw?.author || !raw.value?.text) return null;
    return {
      author: raw.author,
      text: raw.value.text,
      uri: raw.uri
    };
  }

  function engagementScore(post: BskyPost): number {
    return (
      (post.likeCount ?? 0) +
      (post.repostCount ?? 0) +
      (post.replyCount ?? 0) +
      (post.quoteCount ?? 0)
    );
  }

  function itemTimestamp(item: BskyFeedItem): number {
    const iso = item.reason?.indexedAt ?? item.post.record.createdAt ?? item.post.indexedAt;
    const ms = Date.parse(iso);
    return Number.isNaN(ms) ? 0 : ms;
  }

  let counts = $derived.by(() => {
    let mine = 0;
    let originals = 0;
    let replies = 0;
    let media = 0;
    for (const item of feedItems) {
      const isRepost = !!item.reason;
      const isReply = !!item.reply;
      if (!isRepost) {
        mine += 1;
        if (isReply) replies += 1;
        else originals += 1;
      }
      if (getPostImages(item.post).length > 0) media += 1;
    }
    return { all: feedItems.length, mine, originals, replies, media };
  });

  let filteredAndSortedFeed = $derived.by(() => {
    const filtered = feedItems.filter((item) => {
      const isRepost = !!item.reason;
      const isReply = !!item.reply;

      if (activeFilter === 'mine') return !isRepost;
      if (activeFilter === 'originals') return !isRepost && !isReply;
      if (activeFilter === 'replies') return !isRepost && isReply;
      if (activeFilter === 'media') return getPostImages(item.post).length > 0;
      return true;
    });

    const sorted = [...filtered];
    if (sortMode === 'engagement') {
      sorted.sort((a, b) => {
        const aRepost = !!a.reason;
        const bRepost = !!b.reason;
        // Keep own posts & replies ahead of reposts so viral reposts never bury them
        if (aRepost !== bRepost) return aRepost ? 1 : -1;
        if (!aRepost && !bRepost) {
          const diff = engagementScore(b.post) - engagementScore(a.post);
          if (diff !== 0) return diff;
        }
        return itemTimestamp(b) - itemTimestamp(a);
      });
    } else {
      sorted.sort((a, b) => itemTimestamp(b) - itemTimestamp(a));
    }
    return sorted;
  });

  function estimateTileWeight(item: BskyFeedItem): number {
    let weight = 2.4;
    const textLen = item.post.record.text?.length ?? 0;
    weight += Math.ceil(textLen / 46) * 0.72;
    const images = getPostImages(item.post);
    if (images.length === 1) weight += 5.0;
    else if (images.length > 1) weight += 4.2;
    if (getPostExternal(item.post)) weight += 3.2;
    if (getQuotedRecord(item.post)) weight += 2.6;
    if (item.reason || item.reply) weight += 0.6;
    return weight;
  }

  let columns = $derived.by(() => {
    const n = Math.max(1, colCount);
    const cols: BskyFeedItem[][] = Array.from({ length: n }, () => []);
    const heights: number[] = Array.from({ length: n }, () => 0);

    for (const item of filteredAndSortedFeed) {
      let shortest = 0;
      for (let i = 1; i < n; i++) {
        if (heights[i] < heights[shortest]) shortest = i;
      }
      cols[shortest].push(item);
      heights[shortest] += estimateTileWeight(item);
    }

    return cols;
  });

  function getPostWebUrl(uri: string, authorHandle: string): string {
    const rkey = uri.split('/').pop() || '';
    return `https://bsky.app/profile/${authorHandle}/post/${rkey}`;
  }

  function safeHostname(uri: string): string {
    try {
      return new URL(uri).hostname.replace(/^www\./, '');
    } catch {
      return uri;
    }
  }

  function formatRelativeDate(isoStr: string): string {
    try {
      const postDate = new Date(isoStr);
      const now = new Date();
      const diffMs = now.getTime() - postDate.getTime();
      const diffSecs = Math.floor(diffMs / 1000);
      const diffMins = Math.floor(diffSecs / 60);
      const diffHours = Math.floor(diffMins / 60);
      const diffDays = Math.floor(diffHours / 24);

      if (diffSecs < 60) return 'now';
      if (diffMins < 60) return `${diffMins}m`;
      if (diffHours < 24) return `${diffHours}h`;
      if (diffDays < 7) return `${diffDays}d`;

      return postDate.toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
        year: postDate.getFullYear() !== now.getFullYear() ? '2-digit' : undefined
      });
    } catch {
      return isoStr;
    }
  }

  function formatPostText(text: string): string {
    if (!text) return '';
    let escaped = text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');

    escaped = escaped.replace(
      /(https?:\/\/[^\s]+)/g,
      '<a href="$1" target="_blank" rel="noopener noreferrer" class="post-link">$1</a>'
    );

    escaped = escaped.replace(
      /@([a-zA-Z0-9.-]+)/g,
      '<a href="https://bsky.app/profile/$1" target="_blank" rel="noopener noreferrer" class="post-mention">@$1</a>'
    );

    escaped = escaped.replace(
      /#([a-zA-Z0-9_]+)/g,
      '<a href="https://bsky.app/hashtag/$1" target="_blank" rel="noopener noreferrer" class="post-tag">#$1</a>'
    );

    return escaped;
  }

  onMount(() => {
    const updateCols = () => {
      colCount = computeColCount(window.innerWidth);
    };
    updateCols();
    window.addEventListener('resize', updateCols);
    loadInitial();
    return () => window.removeEventListener('resize', updateCols);
  });
</script>

<svelte:window
  onkeydown={(e) => {
    if (e.key === 'Escape' && selectedImage) selectedImage = null;
  }}
/>

<Seo
  title="Microblog — Sqrt-1"
  description="Short thoughts, links, and status updates fetched live from @sqrt.fyi on Bluesky."
  path="/microblog"
/>

<div class="microblog-container">
  <header class="microblog-header">
    <div class="header-top">
      <div class="header-title-row">
        <h1 class="microblog-title">microblog</h1>
        <span class="live-badge" title="Live AT Protocol feed">
          <span class="live-dot"></span>
          LIVE
        </span>
      </div>
      <p class="microblog-desc">
        Live from
        <a
          href="https://bsky.app/profile/{BSKY_HANDLE}"
          target="_blank"
          rel="noopener noreferrer"
          class="bsky-profile-link"
        >@{BSKY_HANDLE}</a>
        &middot; own posts &amp; replies ranked by engagement
      </p>
    </div>

    <div class="controls-bar">
      <div class="segmented-group" role="tablist" aria-label="Post filter options">
        <button
          type="button"
          role="tab"
          aria-selected={activeFilter === 'all'}
          class="seg-btn"
          class:is-active={activeFilter === 'all'}
          onclick={() => (activeFilter = 'all')}
        >
          All <span class="seg-count">{counts.all}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeFilter === 'mine'}
          class="seg-btn"
          class:is-active={activeFilter === 'mine'}
          onclick={() => (activeFilter = 'mine')}
        >
          Posts &amp; Replies <span class="seg-count">{counts.mine}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeFilter === 'originals'}
          class="seg-btn"
          class:is-active={activeFilter === 'originals'}
          onclick={() => (activeFilter = 'originals')}
        >
          Originals <span class="seg-count">{counts.originals}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeFilter === 'replies'}
          class="seg-btn"
          class:is-active={activeFilter === 'replies'}
          onclick={() => (activeFilter = 'replies')}
        >
          Replies <span class="seg-count">{counts.replies}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeFilter === 'media'}
          class="seg-btn"
          class:is-active={activeFilter === 'media'}
          onclick={() => (activeFilter = 'media')}
        >
          Media <span class="seg-count">{counts.media}</span>
        </button>
      </div>

      <div class="segmented-group" role="group" aria-label="Sort order">
        <button
          type="button"
          aria-pressed={sortMode === 'engagement'}
          class="seg-btn"
          class:is-active={sortMode === 'engagement'}
          onclick={() => (sortMode = 'engagement')}
        >
          Top Engagement
        </button>
        <button
          type="button"
          aria-pressed={sortMode === 'recent'}
          class="seg-btn"
          class:is-active={sortMode === 'recent'}
          onclick={() => (sortMode = 'recent')}
        >
          Recent
        </button>
      </div>
    </div>
  </header>

  {#if isLoading}
    <div class="state-box" aria-live="polite">
      <div class="spinner" aria-hidden="true"></div>
      <p class="loading-text">Fetching posts from AT Protocol...</p>
    </div>
  {:else if errorMessage && feedItems.length === 0}
    <div class="state-box error-box" role="alert">
      <p class="error-msg">{errorMessage}</p>
      <div class="error-actions">
        <button type="button" class="action-btn" onclick={loadInitial}>
          Retry
        </button>
        <a
          href="https://bsky.app/profile/{BSKY_HANDLE}"
          target="_blank"
          rel="noopener noreferrer"
          class="action-btn action-btn--ghost"
        >
          View on Bluesky &rarr;
        </a>
      </div>
    </div>
  {:else if filteredAndSortedFeed.length === 0}
    <div class="state-box">
      <p class="empty-msg">No posts match this filter.</p>
    </div>
  {:else}
    <div class="tessellation-grid" style:--cols={colCount}>
      {#each columns as col, colIdx (colIdx)}
        <div class="tessellation-col">
          {#each col as item (itemKey(item))}
            {@const isRepost = !!item.reason}
            {@const isReply = !!item.reply && !isRepost}
            {@const post = item.post}
            {@const postUrl = getPostWebUrl(post.uri, post.author.handle)}
            {@const images = getPostImages(post)}
            {@const external = getPostExternal(post)}
            {@const quoted = getQuotedRecord(post)}
            {@const score = engagementScore(post)}

            <article
              class="post-tile"
              class:is-repost={isRepost}
              class:is-reply={isReply}
            >
              {#if isRepost || isReply}
                <div class="tile-context" class:is-repost-ctx={isRepost}>
                  {#if isRepost}
                    <span class="ctx-glyph" aria-hidden="true">&#x21BB;</span>
                    <span>reposted</span>
                  {:else if item.reply}
                    <span class="ctx-glyph" aria-hidden="true">&#x21B5;</span>
                    <span>reply to @{item.reply.parent?.author?.handle || 'user'}</span>
                  {/if}
                </div>
              {/if}

              <div class="tile-header">
                <div class="author-area">
                  {#if post.author.avatar}
                    <img
                      src={post.author.avatar}
                      alt="{post.author.displayName || post.author.handle} avatar"
                      class="author-avatar"
                      loading="lazy"
                    />
                  {:else}
                    <div class="avatar-placeholder" aria-hidden="true">
                      {(post.author.displayName || post.author.handle).charAt(0).toUpperCase()}
                    </div>
                  {/if}

                  <div class="author-meta">
                    <span class="author-name">{post.author.displayName || post.author.handle}</span>
                    <a
                      href="https://bsky.app/profile/{post.author.handle}"
                      target="_blank"
                      rel="noopener noreferrer"
                      class="author-handle"
                    >@{post.author.handle}</a>
                  </div>
                </div>

                <time
                  datetime={post.record.createdAt}
                  class="post-time"
                  title={new Date(post.record.createdAt).toLocaleString()}
                >
                  {formatRelativeDate(post.record.createdAt)}
                </time>
              </div>

              {#if post.record.text}
                <div class="post-content">
                  <!-- eslint-disable-next-line svelte/no-at-html-tags -->
                  {@html formatPostText(post.record.text)}
                </div>
              {/if}

              {#if images.length > 0}
                <div
                  class="images-grid"
                  class:grid-single={images.length === 1}
                  class:grid-multi={images.length > 1}
                >
                  {#each images as img (img.fullsize)}
                    <button
                      type="button"
                      class="image-trigger"
                      onclick={() => (selectedImage = { src: img.fullsize, alt: img.alt || 'Post image' })}
                      aria-label="Enlarge image"
                    >
                      <img
                        src={img.thumb}
                        alt={img.alt || 'Bluesky post attachment'}
                        loading="lazy"
                        class="post-image"
                      />
                    </button>
                  {/each}
                </div>
              {/if}

              {#if quoted}
                <div class="quote-card">
                  <div class="quote-author">
                    <span class="quote-name">{quoted.author.displayName || quoted.author.handle}</span>
                    <span class="quote-handle">@{quoted.author.handle}</span>
                  </div>
                  <p class="quote-text">{quoted.text}</p>
                </div>
              {/if}

              {#if external}
                <a
                  href={external.uri}
                  target="_blank"
                  rel="noopener noreferrer"
                  class="external-card"
                >
                  {#if external.thumb}
                    <img
                      src={external.thumb}
                      alt=""
                      class="external-thumb"
                      loading="lazy"
                    />
                  {/if}
                  <div class="external-text">
                    <span class="external-title">{external.title}</span>
                    {#if external.description}
                      <p class="external-desc">{external.description}</p>
                    {/if}
                    <span class="external-domain">{safeHostname(external.uri)}</span>
                  </div>
                </a>
              {/if}

              <footer class="tile-footer">
                <div class="post-metrics">
                  <span class="metric-item" title="Likes">
                    <svg class="metric-icon" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                      <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4.318 6.318a4.5 4.5 0 000 6.364L12 20.364l7.682-7.682a4.5 4.5 0 00-6.364-6.364L12 7.636l-1.318-1.318a4.5 4.5 0 00-6.364 0z" />
                    </svg>
                    {post.likeCount || 0}
                  </span>

                  <span class="metric-item" title="Reposts">
                    <svg class="metric-icon" fill="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                      <path d="M4.5 3.75a3 3 0 00-3 3v.75h1.5v-.75a1.5 1.5 0 011.5-1.5h11.44l-2.72 2.72 1.06 1.06 4.5-4.5-4.5-4.5-1.06 1.06 2.72 2.72H4.5zm15 16.5a3 3 0 003-3v-.75h-1.5v.75a1.5 1.5 0 01-1.5 1.5H8.06l2.72-2.72-1.06-1.06-4.5 4.5 4.5 4.5 1.06-1.06-2.72-2.72h11.44z" />
                    </svg>
                    {post.repostCount || 0}
                  </span>

                  <span class="metric-item" title="Replies">
                    <svg class="metric-icon" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                      <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z" />
                    </svg>
                    {post.replyCount || 0}
                  </span>

                  {#if post.quoteCount}
                    <span class="metric-item" title="Quotes">
                      &ldquo;{post.quoteCount}
                    </span>
                  {/if}
                </div>

                <div class="footer-right">
                  {#if sortMode === 'engagement' && !isRepost && score > 0}
                    <span class="eng-pill" title="Total engagement (likes + reposts + replies + quotes)">
                      &Sigma;{score}
                    </span>
                  {/if}
                  <a
                    href={postUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    class="post-permalink"
                    title="Open on Bluesky"
                    aria-label="Open post on Bluesky"
                  >
                    &#x2197;
                  </a>
                </div>
              </footer>
            </article>
          {/each}
        </div>
      {/each}
    </div>

    <div class="pagination-footer">
      {#if hasMore}
        <button
          type="button"
          onclick={loadMore}
          disabled={isLoadingMore || isFetchingAll}
          class="action-btn"
        >
          {#if isLoadingMore}
            <span class="spinner-small" aria-hidden="true"></span>
            Loading...
          {:else}
            Load More
          {/if}
        </button>

        <button
          type="button"
          onclick={loadAllPosts}
          disabled={isFetchingAll || isLoadingMore}
          class="action-btn action-btn--ghost"
        >
          {#if isFetchingAll}
            <span class="spinner-small" aria-hidden="true"></span>
            Fetching All ({feedItems.length})...
          {:else}
            Fetch All
          {/if}
        </button>
      {:else}
        <span class="end-badge">{feedItems.length} posts loaded</span>
      {/if}
    </div>
  {/if}
</div>

{#if selectedImage}
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div class="lightbox-overlay" onclick={() => (selectedImage = null)}>
    <div class="lightbox-dialog">
      <img src={selectedImage.src} alt={selectedImage.alt} class="lightbox-img" />
      <button
        type="button"
        class="lightbox-close"
        onclick={() => (selectedImage = null)}
        aria-label="Close image"
      >
        &times;
      </button>
    </div>
  </div>
{/if}

<style>
  .microblog-container {
    --seam: oklch(1 0 0 / 0.14);
    --seam-strong: oklch(1 0 0 / 0.34);
    --tile-bg: oklch(0.155 0 0);
    --tile-repost: oklch(0.138 0 0);
    --tile-hover: oklch(0.185 0 0);

    max-width: 90rem;
    margin: 0 auto;
    display: flex;
    flex-direction: column;
    gap: 1.25rem;
    padding-bottom: 3rem;
    width: 100%;
  }

  /* Header */
  .microblog-header {
    display: flex;
    flex-direction: column;
    gap: 0.9rem;
  }

  .header-top {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 0.75rem 1.5rem;
    flex-wrap: wrap;
  }

  .header-title-row {
    display: flex;
    align-items: center;
    gap: 0.75rem;
  }

  .microblog-title {
    font-weight: 500;
    font-size: 2.5rem;
    line-height: 1;
    letter-spacing: -0.025em;
    color: var(--text);
    margin: 0;
  }

  .live-badge {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    font-family: "IBM Plex Mono", monospace;
    font-size: 0.65rem;
    letter-spacing: 0.14em;
    color: oklch(0.84 0.16 150);
    background: oklch(0.84 0.16 150 / 0.08);
    border: 1px solid oklch(0.84 0.16 150 / 0.3);
    padding: 0.18rem 0.45rem;
    border-radius: 0;
  }

  .live-dot {
    width: 5px;
    height: 5px;
    border-radius: 0;
    background-color: currentColor;
    animation: livePulse 2s infinite ease-in-out;
  }

  @keyframes livePulse {
    0%, 100% { opacity: 1; }
    50% { opacity: 0.3; }
  }

  .microblog-desc {
    font-family: "IBM Plex Mono", monospace;
    font-size: 0.76rem;
    color: var(--text-secondary);
    line-height: 1.4;
  }

  .bsky-profile-link {
    color: var(--text);
    text-decoration: underline;
    text-underline-offset: 3px;
  }

  .bsky-profile-link:hover {
    color: oklch(0.8 0.15 220);
  }

  /* Controls */
  .controls-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    flex-wrap: wrap;
  }

  .segmented-group {
    display: inline-flex;
    flex-wrap: wrap;
    border-top: 1px solid var(--seam);
    border-left: 1px solid var(--seam);
  }

  .seg-btn {
    font-family: "IBM Plex Mono", monospace;
    font-size: 0.72rem;
    letter-spacing: 0.04em;
    padding: 0.36rem 0.65rem;
    border: none;
    border-right: 1px solid var(--seam);
    border-bottom: 1px solid var(--seam);
    border-radius: 0;
    background: var(--tile-bg);
    color: var(--text-secondary);
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    transition: background-color 0.15s ease, color 0.15s ease;
  }

  .seg-btn:hover {
    background: var(--tile-hover);
    color: var(--text);
  }

  .seg-btn.is-active {
    background: var(--text);
    color: var(--bg);
    font-weight: 500;
  }

  .seg-count {
    font-variant-numeric: tabular-nums;
    opacity: 0.68;
    font-size: 0.68rem;
  }

  /* Tessellation Grid */
  .tessellation-grid {
    display: grid;
    grid-template-columns: repeat(var(--cols), minmax(0, 1fr));
    border-top: 1px solid var(--seam);
    border-left: 1px solid var(--seam);
    width: 100%;
  }

  .tessellation-col {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }

  .post-tile {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    padding: 0.8rem 0.9rem;
    background: var(--tile-bg);
    border-right: 1px solid var(--seam);
    border-bottom: 1px solid var(--seam);
    border-radius: 0;
    min-width: 0;
    transition: background-color 0.15s ease, box-shadow 0.15s ease;
  }

  .post-tile:last-child {
    flex: 1;
  }

  .post-tile.is-repost {
    background: var(--tile-repost);
  }

  .post-tile.is-reply {
    box-shadow: inset 2px 0 0 oklch(0.75 0.12 230 / 0.45);
  }

  .post-tile:hover {
    background: var(--tile-hover);
    box-shadow: inset 0 0 0 1px var(--seam-strong);
  }

  .tile-context {
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
    font-family: "IBM Plex Mono", monospace;
    font-size: 0.66rem;
    letter-spacing: 0.03em;
    color: oklch(0.75 0.08 230);
    margin-bottom: -0.15rem;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .tile-context.is-repost-ctx {
    color: oklch(0.76 0.11 155);
  }

  .ctx-glyph {
    font-size: 0.78rem;
    line-height: 1;
  }

  .tile-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    min-width: 0;
  }

  .author-area {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    min-width: 0;
  }

  .author-avatar,
  .avatar-placeholder {
    width: 26px;
    height: 26px;
    border-radius: 0;
    flex-shrink: 0;
    border: 1px solid var(--seam);
  }

  .author-avatar {
    object-fit: cover;
  }

  .avatar-placeholder {
    background: oklch(1 0 0 / 0.08);
    display: grid;
    place-items: center;
    font-family: "IBM Plex Mono", monospace;
    font-size: 0.7rem;
    font-weight: 600;
    color: var(--text);
  }

  .author-meta {
    display: flex;
    align-items: baseline;
    gap: 0.35rem;
    min-width: 0;
    overflow: hidden;
  }

  .author-name {
    font-size: 0.82rem;
    font-weight: 600;
    color: var(--text);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .author-handle {
    font-family: "IBM Plex Mono", monospace;
    font-size: 0.68rem;
    color: var(--text-secondary);
    text-decoration: none;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .author-handle:hover {
    color: var(--text);
    text-decoration: underline;
  }

  .post-time {
    font-family: "IBM Plex Mono", monospace;
    font-size: 0.68rem;
    color: var(--text-secondary);
    opacity: 0.75;
    white-space: nowrap;
    flex-shrink: 0;
  }

  /* Post Content */
  .post-content {
    font-size: 0.875rem;
    line-height: 1.48;
    color: var(--text);
    white-space: pre-wrap;
    word-break: break-word;
  }

  .post-content :global(.post-link) {
    color: oklch(0.78 0.14 235);
    text-decoration: underline;
    text-underline-offset: 2px;
    word-break: break-all;
  }

  .post-content :global(.post-mention),
  .post-content :global(.post-tag) {
    color: oklch(0.8 0.12 200);
    font-family: "IBM Plex Mono", monospace;
    font-size: 0.92em;
    text-decoration: none;
  }

  .post-content :global(.post-mention:hover),
  .post-content :global(.post-tag:hover) {
    text-decoration: underline;
  }

  /* Images Grid */
  .images-grid {
    display: grid;
    gap: 2px;
    border: 1px solid var(--seam);
    background: var(--seam);
    border-radius: 0;
  }

  .grid-single {
    grid-template-columns: 1fr;
  }

  .grid-multi {
    grid-template-columns: 1fr 1fr;
  }

  .image-trigger {
    background: var(--bg);
    border: none;
    padding: 0;
    cursor: pointer;
    display: block;
    width: 100%;
    overflow: hidden;
    border-radius: 0;
  }

  .post-image {
    width: 100%;
    max-height: 220px;
    object-fit: cover;
    display: block;
    border-radius: 0;
    transition: opacity 0.15s ease;
  }

  .grid-multi .post-image {
    height: 135px;
  }

  .image-trigger:hover .post-image {
    opacity: 0.88;
  }

  /* Quoted Post */
  .quote-card {
    border: 1px solid var(--seam);
    background: oklch(1 0 0 / 0.025);
    padding: 0.55rem 0.65rem;
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    border-radius: 0;
  }

  .quote-author {
    display: flex;
    align-items: baseline;
    gap: 0.35rem;
    min-width: 0;
  }

  .quote-name {
    font-size: 0.74rem;
    font-weight: 600;
    color: var(--text);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .quote-handle {
    font-family: "IBM Plex Mono", monospace;
    font-size: 0.66rem;
    color: var(--text-secondary);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .quote-text {
    font-size: 0.78rem;
    line-height: 1.4;
    color: var(--text-secondary);
    display: -webkit-box;
    -webkit-line-clamp: 4;
    line-clamp: 4;
    -webkit-box-orient: vertical;
    overflow: hidden;
    white-space: pre-wrap;
    word-break: break-word;
  }

  /* External Link Card */
  .external-card {
    display: flex;
    flex-direction: column;
    border: 1px solid var(--seam);
    border-radius: 0;
    overflow: hidden;
    text-decoration: none;
    background: oklch(1 0 0 / 0.02);
    transition: background-color 0.15s ease, border-color 0.15s ease;
  }

  .external-card:hover {
    background: oklch(1 0 0 / 0.05);
    border-color: var(--seam-strong);
  }

  .external-thumb {
    width: 100%;
    height: 115px;
    object-fit: cover;
    display: block;
    border-bottom: 1px solid var(--seam);
  }

  .external-text {
    padding: 0.5rem 0.65rem;
    display: flex;
    flex-direction: column;
    gap: 0.18rem;
  }

  .external-title {
    font-size: 0.8rem;
    font-weight: 600;
    color: var(--text);
    line-height: 1.3;
  }

  .external-desc {
    font-size: 0.74rem;
    color: var(--text-secondary);
    line-height: 1.35;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }

  .external-domain {
    font-family: "IBM Plex Mono", monospace;
    font-size: 0.65rem;
    color: var(--text-secondary);
    opacity: 0.7;
  }

  /* Footer */
  .tile-footer {
    margin-top: auto;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    padding-top: 0.45rem;
    border-top: 1px solid oklch(1 0 0 / 0.06);
    font-family: "IBM Plex Mono", monospace;
    font-size: 0.68rem;
    font-variant-numeric: tabular-nums;
    color: var(--text-secondary);
  }

  .post-metrics {
    display: flex;
    align-items: center;
    gap: 0.75rem;
  }

  .metric-item {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
  }

  .metric-icon {
    width: 12px;
    height: 12px;
    opacity: 0.6;
  }

  .footer-right {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
  }

  .eng-pill {
    font-size: 0.64rem;
    color: var(--text);
    opacity: 0.7;
    padding: 0.05rem 0.3rem;
    border: 1px solid var(--seam);
  }

  .post-permalink {
    color: var(--text-secondary);
    text-decoration: none;
    font-size: 0.8rem;
    line-height: 1;
    padding: 0.1rem 0.25rem;
    transition: color 0.15s ease;
  }

  .post-permalink:hover {
    color: var(--text);
  }

  /* Loading and Error States */
  .state-box {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 0.9rem;
    padding: 4rem 1rem;
    color: var(--text-secondary);
    text-align: center;
    border: 1px solid var(--seam);
    border-radius: 0;
  }

  .spinner {
    width: 24px;
    height: 24px;
    border: 2px solid oklch(1 0 0 / 0.1);
    border-top-color: var(--text);
    border-radius: 0;
    animation: spin 0.8s linear infinite;
  }

  .spinner-small {
    display: inline-block;
    width: 12px;
    height: 12px;
    border: 2px solid oklch(1 0 0 / 0.2);
    border-top-color: currentColor;
    border-radius: 0;
    animation: spin 0.8s linear infinite;
    margin-right: 0.4rem;
  }

  @keyframes spin {
    to { transform: rotate(360deg); }
  }

  .loading-text,
  .empty-msg {
    font-family: "IBM Plex Mono", monospace;
    font-size: 0.8rem;
  }

  .error-box {
    background: oklch(0.2 0.05 25);
    border-color: oklch(0.5 0.15 25 / 0.5);
  }

  .error-msg {
    color: oklch(0.85 0.12 30);
    font-size: 0.88rem;
  }

  .error-actions {
    display: flex;
    gap: 0.75rem;
    flex-wrap: wrap;
    justify-content: center;
  }

  /* Pagination Footer */
  .pagination-footer {
    display: flex;
    justify-content: center;
    align-items: center;
    gap: 0.75rem;
    padding: 1rem 0;
    flex-wrap: wrap;
  }

  .action-btn {
    display: inline-flex;
    align-items: center;
    font-family: "IBM Plex Mono", monospace;
    font-size: 0.76rem;
    letter-spacing: 0.05em;
    padding: 0.5rem 1.1rem;
    background: var(--tile-bg);
    border: 1px solid var(--seam);
    border-radius: 0;
    color: var(--text);
    cursor: pointer;
    text-decoration: none;
    transition: background-color 0.15s ease, border-color 0.15s ease;
  }

  .action-btn:hover:not(:disabled) {
    background: var(--tile-hover);
    border-color: var(--seam-strong);
  }

  .action-btn:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  .action-btn--ghost {
    background: transparent;
    border-style: dashed;
    color: var(--text-secondary);
  }

  .action-btn--ghost:hover:not(:disabled) {
    color: var(--text);
  }

  .end-badge {
    font-family: "IBM Plex Mono", monospace;
    font-size: 0.72rem;
    color: var(--text-secondary);
    padding: 0.35rem 0.75rem;
    border: 1px solid var(--seam);
    border-radius: 0;
  }

  /* Lightbox */
  .lightbox-overlay {
    position: fixed;
    inset: 0;
    background: oklch(0 0 0 / 0.92);
    z-index: 10000;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 2rem;
  }

  .lightbox-dialog {
    position: relative;
    max-width: 90vw;
    max-height: 90vh;
  }

  .lightbox-img {
    max-width: 100%;
    max-height: 90vh;
    border-radius: 0;
    border: 1px solid var(--seam);
    box-shadow: 0 25px 50px -12px oklch(0 0 0 / 0.85);
  }

  .lightbox-close {
    position: absolute;
    top: -2.25rem;
    right: 0;
    font-size: 1.75rem;
    line-height: 1;
    color: white;
    background: transparent;
    border: none;
    cursor: pointer;
    opacity: 0.8;
  }

  .lightbox-close:hover {
    opacity: 1;
  }

  @media (max-width: 640px) {
    .microblog-title {
      font-size: 2rem;
    }
    .post-tile {
      padding: 0.75rem;
    }
  }
</style>
