<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import PageHeader from '$lib/PageHeader.svelte';
  import EmptyState from '$lib/EmptyState.svelte';
  import { notificationState } from '$lib/notificationState.svelte';
  import { isTauri } from '$lib/utils';
  import {
    BLUESKY_CONFIG_PATH,
    DEFAULT_BSKY_HANDLE,
    DEFAULT_BSKY_SERVICE,
    MAX_POST_GRAPHEMES,
    MAX_POST_IMAGES,
    countGraphemes,
    createBlueskyPost,
    deleteBlueskyPost,
    fetchAuthorFeed,
    getBskyPostUrl,
    loadBlueskyConfig,
    readImageDimensions,
    saveBlueskyConfig,
    type BlueskyConfig,
    type BskyFeedViewPost,
    type PendingImage
  } from '$lib/bluesky';

  type FeedFilter = 'all' | 'mine' | 'originals' | 'reposts' | 'media';

  interface PostImageView {
    thumb: string;
    fullsize: string;
    alt?: string;
  }

  interface PostExternalView {
    uri: string;
    title: string;
    description: string;
    thumb?: string;
  }

  interface QuotedView {
    authorHandle: string;
    authorName: string;
    text: string;
  }

  let config = $state<BlueskyConfig | null>(null);
  let showSettings = $state(false);
  let formHandle = $state(DEFAULT_BSKY_HANDLE);
  let formPassword = $state('');
  let formService = $state(DEFAULT_BSKY_SERVICE);
  let isSavingConfig = $state(false);

  let feedItems = $state<BskyFeedViewPost[]>([]);
  let cursor = $state<string | undefined>(undefined);
  let hasMore = $state(false);
  let isLoadingFeed = $state(true);
  let isLoadingMore = $state(false);
  let feedError = $state<string | null>(null);
  let activeFilter = $state<FeedFilter>('all');

  let draftText = $state('');
  let pendingImages = $state<PendingImage[]>([]);
  let isPosting = $state(false);
  let isDragOver = $state(false);
  let deletingUri = $state<string | null>(null);
  let lightboxImage = $state<{ src: string; alt: string } | null>(null);
  let fileInputEl = $state<HTMLInputElement | null>(null);

  let activeHandle = $derived(config?.handle || DEFAULT_BSKY_HANDLE);
  let graphemeCount = $derived(countGraphemes(draftText.trim()));
  let isOverLimit = $derived(graphemeCount > MAX_POST_GRAPHEMES);
  let canPost = $derived(
    !isPosting &&
      !isOverLimit &&
      (draftText.trim().length > 0 || pendingImages.length > 0)
  );

  function itemKey(item: BskyFeedViewPost): string {
    const reason = item.reason as { indexedAt?: string } | undefined;
    return `${item.post.uri}::${reason?.indexedAt ?? item.post.indexedAt}`;
  }

  function getPostText(item: BskyFeedViewPost): string {
    const record = item.post.record as { text?: string } | undefined;
    return typeof record?.text === 'string' ? record.text : '';
  }

  function getPostCreatedAt(item: BskyFeedViewPost): string {
    const record = item.post.record as { createdAt?: string } | undefined;
    return typeof record?.createdAt === 'string' ? record.createdAt : item.post.indexedAt;
  }

  function getPostImages(item: BskyFeedViewPost): PostImageView[] {
    const embed = item.post.embed as
      | { images?: PostImageView[]; media?: { images?: PostImageView[] } }
      | undefined;
    if (embed?.images?.length) return embed.images;
    if (embed?.media?.images?.length) return embed.media.images;
    return [];
  }

  function getPostExternal(item: BskyFeedViewPost): PostExternalView | null {
    const embed = item.post.embed as
      | { external?: PostExternalView; media?: { external?: PostExternalView } }
      | undefined;
    return embed?.external ?? embed?.media?.external ?? null;
  }

  function getQuotedPost(item: BskyFeedViewPost): QuotedView | null {
    const embed = item.post.embed as
      | {
          record?: {
            author?: { handle?: string; displayName?: string };
            value?: { text?: string };
            record?: {
              author?: { handle?: string; displayName?: string };
              value?: { text?: string };
            };
          };
        }
      | undefined;
    const raw = embed?.record?.record ?? embed?.record;
    const text = raw?.value?.text;
    const handle = raw?.author?.handle;
    if (!text || !handle) return null;
    return {
      authorHandle: handle,
      authorName: raw.author?.displayName || handle,
      text
    };
  }

  function getReplyParentHandle(item: BskyFeedViewPost): string | null {
    const parent = item.reply?.parent as { author?: { handle?: string } } | undefined;
    return parent?.author?.handle ?? null;
  }

  let counts = $derived.by(() => {
    let mine = 0;
    let originals = 0;
    let reposts = 0;
    let media = 0;
    for (const item of feedItems) {
      const isRepost = !!item.reason;
      const isReply = !!item.reply;
      if (isRepost) {
        reposts += 1;
      } else {
        mine += 1;
        if (!isReply) originals += 1;
      }
      if (getPostImages(item).length > 0) media += 1;
    }
    return { all: feedItems.length, mine, originals, reposts, media };
  });

  let filteredFeed = $derived.by(() =>
    feedItems.filter((item) => {
      const isRepost = !!item.reason;
      const isReply = !!item.reply;
      if (activeFilter === 'mine') return !isRepost;
      if (activeFilter === 'originals') return !isRepost && !isReply;
      if (activeFilter === 'reposts') return isRepost;
      if (activeFilter === 'media') return getPostImages(item).length > 0;
      return true;
    })
  );

  function mergeFeed(existing: BskyFeedViewPost[], incoming: BskyFeedViewPost[]): BskyFeedViewPost[] {
    const seen = new Set(existing.map(itemKey));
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

  async function loadFeed() {
    isLoadingFeed = true;
    feedError = null;
    const res = await fetchAuthorFeed(activeHandle, undefined, 50, config);
    if (res.isOk()) {
      feedItems = mergeFeed([], res.value.items);
      cursor = res.value.cursor;
      hasMore = !!res.value.cursor;
    } else {
      feedError = res.error.message;
    }
    isLoadingFeed = false;
  }

  async function loadMore() {
    if (isLoadingMore || !cursor) return;
    isLoadingMore = true;
    const res = await fetchAuthorFeed(activeHandle, cursor, 50, config);
    if (res.isOk()) {
      feedItems = mergeFeed(feedItems, res.value.items);
      cursor = res.value.cursor;
      hasMore = !!res.value.cursor;
    } else {
      notificationState.error(res.error.message, { title: 'Could not load more posts' });
    }
    isLoadingMore = false;
  }

  async function handleSaveConfig(e: SubmitEvent) {
    e.preventDefault();
    if (isSavingConfig) return;
    isSavingConfig = true;
    const nextConfig: BlueskyConfig = {
      handle: formHandle.trim().replace(/^@/, ''),
      app_password: formPassword.trim(),
      service: formService.trim() || DEFAULT_BSKY_SERVICE
    };
    const res = await saveBlueskyConfig(nextConfig);
    if (res.isOk()) {
      config = nextConfig;
      showSettings = false;
      notificationState.success(`Connected as @${nextConfig.handle}.`, {
        title: 'Bluesky Credentials Saved'
      });
      await loadFeed();
    } else {
      notificationState.error(res.error.message, { title: 'Invalid Credentials' });
    }
    isSavingConfig = false;
  }

  async function addImageFiles(files: FileList | File[]) {
    const incoming = Array.from(files).filter((f) => f.type.startsWith('image/'));
    if (incoming.length === 0) return;

    const remainingSlots = MAX_POST_IMAGES - pendingImages.length;
    if (remainingSlots <= 0) {
      notificationState.warning(`Bluesky allows up to ${MAX_POST_IMAGES} images per post.`, {
        title: 'Attachment Limit'
      });
      return;
    }

    const toAdd = incoming.slice(0, remainingSlots);
    if (incoming.length > remainingSlots) {
      notificationState.warning(
        `Only ${remainingSlots} more ${remainingSlots === 1 ? 'image' : 'images'} can be attached (max ${MAX_POST_IMAGES}).`,
        { title: 'Attachment Limit' }
      );
    }

    for (const file of toAdd) {
      const dimsRes = await readImageDimensions(file);
      if (dimsRes.isErr()) {
        notificationState.error(dimsRes.error.message, { title: 'Image Error' });
        continue;
      }
      pendingImages = [
        ...pendingImages,
        {
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          file,
          previewUrl: URL.createObjectURL(file),
          alt: '',
          width: dimsRes.value.width,
          height: dimsRes.value.height
        }
      ];
    }
  }

  function removePendingImage(id: string) {
    const target = pendingImages.find((img) => img.id === id);
    if (target) URL.revokeObjectURL(target.previewUrl);
    pendingImages = pendingImages.filter((img) => img.id !== id);
  }

  function clearPendingImages() {
    for (const img of pendingImages) {
      URL.revokeObjectURL(img.previewUrl);
    }
    pendingImages = [];
  }

  function handleFileInputChange(e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    if (input.files && input.files.length > 0) {
      void addImageFiles(input.files);
      input.value = '';
    }
  }

  function handlePaste(e: ClipboardEvent) {
    const items = e.clipboardData?.items;
    if (!items) return;
    const files: File[] = [];
    for (const item of items) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
    if (files.length > 0) {
      e.preventDefault();
      void addImageFiles(files);
    }
  }

  function handleDrop(e: DragEvent) {
    e.preventDefault();
    isDragOver = false;
    if (e.dataTransfer?.files?.length) {
      void addImageFiles(e.dataTransfer.files);
    }
  }

  async function handlePublish() {
    if (!canPost) return;
    if (!config) {
      showSettings = true;
      notificationState.info('Add your Bluesky App Password first to publish posts.', {
        title: 'Credentials Needed'
      });
      return;
    }

    isPosting = true;
    const res = await createBlueskyPost(config, draftText, pendingImages);
    if (res.isOk()) {
      draftText = '';
      clearPendingImages();
      notificationState.success('Published to Bluesky.', { title: 'Posted' });
      // Brief pause so Bluesky's AppView indexes the new post before refreshing.
      await new Promise((resolve) => setTimeout(resolve, 650));
      await loadFeed();
    } else {
      notificationState.error(res.error.message, { title: 'Publish Failed' });
    }
    isPosting = false;
  }

  function handleComposerKeydown(e: KeyboardEvent) {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && canPost) {
      e.preventDefault();
      void handlePublish();
    }
  }

  async function handleDeletePost(item: BskyFeedViewPost) {
    if (!config || deletingUri) return;
    const text = getPostText(item);
    const preview = text.length > 120 ? `${text.slice(0, 120)}…` : text || '(image post)';
    if (!confirm(`Delete this Bluesky post?\n\n${preview}`)) return;

    deletingUri = item.post.uri;
    const res = await deleteBlueskyPost(config, item.post.uri);
    if (res.isOk()) {
      feedItems = feedItems.filter((entry) => entry.post.uri !== item.post.uri);
      notificationState.success('Post deleted from Bluesky.', { title: 'Deleted' });
    } else {
      notificationState.error(res.error.message, { title: 'Delete Failed' });
    }
    deletingUri = null;
  }

  function formatRelativeDate(isoStr: string): string {
    const ms = Date.parse(isoStr);
    if (Number.isNaN(ms)) return isoStr;
    const diffSecs = Math.floor((Date.now() - ms) / 1000);
    if (diffSecs < 60) return 'just now';
    const diffMins = Math.floor(diffSecs / 60);
    if (diffMins < 60) return `${diffMins}m ago`;
    const diffHours = Math.floor(diffMins / 60);
    if (diffHours < 24) return `${diffHours}h ago`;
    const diffDays = Math.floor(diffHours / 24);
    if (diffDays < 7) return `${diffDays}d ago`;
    const d = new Date(ms);
    return d.toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      year: d.getFullYear() !== new Date().getFullYear() ? 'numeric' : undefined
    });
  }

  function formatFileSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  function safeHostname(uri: string): string {
    try {
      return new URL(uri).hostname.replace(/^www\./, '');
    } catch {
      return uri;
    }
  }

  onMount(async () => {
    if (isTauri()) {
      const cfgRes = await loadBlueskyConfig();
      if (cfgRes.isOk() && cfgRes.value) {
        config = cfgRes.value;
        formHandle = cfgRes.value.handle;
        formPassword = cfgRes.value.app_password;
        formService = cfgRes.value.service;
      }
    }
    await loadFeed();
  });

  onDestroy(() => {
    clearPendingImages();
  });
</script>

<svelte:window
  onkeydown={(e) => {
    if (e.key === 'Escape' && lightboxImage) lightboxImage = null;
  }}
/>

<svelte:head>
  <title>Microblog (Bluesky) | Admin</title>
</svelte:head>

<div class="space-y-6">
  <PageHeader title="Microblog">
    <button
      type="button"
      class="btn-secondary flex items-center gap-2 text-xs cursor-pointer"
      onclick={() => (showSettings = !showSettings)}
    >
      <span
        class="w-2 h-2 rounded-full {config ? 'bg-emerald-400' : 'bg-amber-400'}"
        aria-hidden="true"
      ></span>
      <span>{config ? `@${config.handle}` : 'Connect Bluesky'}</span>
    </button>

    <button
      type="button"
      class="btn-secondary flex items-center gap-2 text-xs cursor-pointer"
      onclick={loadFeed}
      disabled={isLoadingFeed}
    >
      <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path
          stroke-linecap="round"
          stroke-linejoin="round"
          stroke-width="2"
          d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"
        />
      </svg>
      <span>{isLoadingFeed ? 'Refreshing…' : 'Refresh'}</span>
    </button>
  </PageHeader>

  <!-- Credentials Panel -->
  {#if showSettings}
    <form class="card p-5 space-y-4 border-sky-500/30" onsubmit={handleSaveConfig}>
      <div class="flex items-start justify-between gap-4">
        <div>
          <h2 class="text-sm font-semibold text-white">Bluesky Credentials</h2>
          <p class="text-xs text-[oklch(0.7107_0.0351_256.79)] mt-0.5">
            Saved locally to gitignored <code class="text-sky-300">{BLUESKY_CONFIG_PATH}</code>.
            Create an App Password in
            <a
              href="https://bsky.app/settings/app-passwords"
              target="_blank"
              rel="noopener noreferrer"
              class="text-sky-400 underline hover:text-sky-300"
            >Bluesky Settings &rarr; App Passwords</a>.
          </p>
        </div>
        <button
          type="button"
          class="text-xs text-[oklch(0.7107_0.0351_256.79)] hover:text-white cursor-pointer"
          onclick={() => (showSettings = false)}
        >
          Close
        </button>
      </div>

      <div class="grid grid-cols-1 md:grid-cols-3 gap-3">
        <label class="block space-y-1">
          <span class="text-xs text-[oklch(0.7107_0.0351_256.79)]">Handle</span>
          <input
            type="text"
            class="input-field text-sm"
            bind:value={formHandle}
            placeholder="sqrt.fyi"
            required
          />
        </label>

        <label class="block space-y-1">
          <span class="text-xs text-[oklch(0.7107_0.0351_256.79)]">App Password</span>
          <input
            type="password"
            class="input-field text-sm font-mono"
            bind:value={formPassword}
            placeholder="xxxx-xxxx-xxxx-xxxx"
            required
          />
        </label>

        <label class="block space-y-1">
          <span class="text-xs text-[oklch(0.7107_0.0351_256.79)]">PDS Service URL</span>
          <input
            type="url"
            class="input-field text-sm font-mono"
            bind:value={formService}
            placeholder="https://bsky.social"
          />
        </label>
      </div>

      <div class="flex justify-end gap-2">
        <button
          type="button"
          class="btn-secondary text-xs cursor-pointer"
          onclick={() => (showSettings = false)}
        >
          Cancel
        </button>
        <button type="submit" class="btn-primary text-xs cursor-pointer" disabled={isSavingConfig}>
          {isSavingConfig ? 'Saving…' : 'Save Credentials'}
        </button>
      </div>
    </form>
  {/if}

  <!-- Composer -->
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <section
    class="card p-5 space-y-3 transition-colors {isDragOver ? 'border-sky-400 bg-sky-500/5' : ''}"
    ondragover={(e) => {
      e.preventDefault();
      isDragOver = true;
    }}
    ondragleave={() => (isDragOver = false)}
    ondrop={handleDrop}
  >
    <div class="flex items-center justify-between gap-2">
      <div class="flex items-center gap-2 text-xs text-[oklch(0.7107_0.0351_256.79)]">
        <span class="font-medium text-white">Compose</span>
        <span>&middot;</span>
        <span class="font-mono">@{activeHandle}</span>
      </div>
      <span class="text-[11px] text-[oklch(0.60_0.02_256.79)]">
        Drop or paste images &middot; Ctrl+Enter to post
      </span>
    </div>

    <textarea
      rows="3"
      class="input-field text-sm resize-y min-h-[5.5rem]"
      placeholder="What's on your mind? Links, @mentions, and #tags are auto-linked."
      bind:value={draftText}
      onkeydown={handleComposerKeydown}
      onpaste={handlePaste}
      disabled={isPosting}
    ></textarea>

    {#if pendingImages.length > 0}
      <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
        {#each pendingImages as img (img.id)}
          <div class="flex gap-3 p-2.5 bg-[oklch(0.1408_0.0044_285.82)] border border-[oklch(0.2739_0.0055_286.03)]">
            <img
              src={img.previewUrl}
              alt={img.alt || 'Attachment preview'}
              class="w-20 h-20 object-cover shrink-0 border border-[oklch(0.2739_0.0055_286.03)]"
            />
            <div class="flex-1 min-w-0 flex flex-col justify-between gap-1.5">
              <div class="flex items-center justify-between gap-2 text-[11px] text-[oklch(0.7107_0.0351_256.79)] font-mono">
                <span class="truncate">{img.width}&times;{img.height} &middot; {formatFileSize(img.file.size)}</span>
                <button
                  type="button"
                  class="text-rose-400 hover:text-rose-300 cursor-pointer shrink-0"
                  onclick={() => removePendingImage(img.id)}
                  aria-label="Remove image"
                >
                  Remove
                </button>
              </div>
              <input
                type="text"
                class="input-field text-xs py-1.5 px-2.5"
                placeholder="Alt text (optional)"
                bind:value={img.alt}
                disabled={isPosting}
              />
            </div>
          </div>
        {/each}
      </div>
    {/if}

    <div class="flex items-center justify-between gap-3 pt-1">
      <div class="flex items-center gap-2">
        <input
          bind:this={fileInputEl}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif"
          multiple
          class="hidden"
          onchange={handleFileInputChange}
        />
        <button
          type="button"
          class="btn-secondary text-xs flex items-center gap-1.5 cursor-pointer"
          onclick={() => fileInputEl?.click()}
          disabled={isPosting || pendingImages.length >= MAX_POST_IMAGES}
        >
          <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path
              stroke-linecap="round"
              stroke-linejoin="round"
              stroke-width="2"
              d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z"
            />
          </svg>
          <span>Attach ({pendingImages.length}/{MAX_POST_IMAGES})</span>
        </button>

        {#if !config}
          <button
            type="button"
            class="text-xs text-amber-400 hover:text-amber-300 underline cursor-pointer"
            onclick={() => (showSettings = true)}
          >
            Set App Password to post
          </button>
        {/if}
      </div>

      <div class="flex items-center gap-3">
        <span
          class="text-xs font-mono tabular-nums {isOverLimit
            ? 'text-rose-400 font-semibold'
            : graphemeCount >= 270
              ? 'text-amber-400'
              : 'text-[oklch(0.7107_0.0351_256.79)]'}"
        >
          {graphemeCount} / {MAX_POST_GRAPHEMES}
        </span>
        <button
          type="button"
          class="btn-primary text-xs cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
          onclick={handlePublish}
          disabled={!canPost}
        >
          {isPosting ? 'Publishing…' : 'Post to Bluesky'}
        </button>
      </div>
    </div>
  </section>

  <!-- Feed Filter Tabs (Pure Chronological, No Algo) -->
  <div class="flex flex-wrap items-center justify-between gap-3">
    <div class="flex flex-wrap gap-1.5" role="tablist" aria-label="Filter feed">
      {#each [
        { id: 'all', label: 'All', count: counts.all },
        { id: 'mine', label: 'Posts & Replies', count: counts.mine },
        { id: 'originals', label: 'Originals', count: counts.originals },
        { id: 'reposts', label: 'Reposts', count: counts.reposts },
        { id: 'media', label: 'Media', count: counts.media }
      ] as tab (tab.id)}
        <button
          type="button"
          role="tab"
          aria-selected={activeFilter === tab.id}
          class="px-3 py-1.5 text-xs font-mono border transition-colors cursor-pointer {activeFilter === tab.id
            ? 'bg-sky-500/15 border-sky-500/40 text-sky-300 font-medium'
            : 'bg-[oklch(0.2103_0.0059_285.89)] border-[oklch(0.2739_0.0055_286.03)] text-[oklch(0.7107_0.0351_256.79)] hover:text-white'}"
          onclick={() => (activeFilter = tab.id as FeedFilter)}
        >
          {tab.label}
          <span class="opacity-65 ml-1">{tab.count}</span>
        </button>
      {/each}
    </div>

    <span class="text-xs font-mono text-[oklch(0.60_0.02_256.79)]">
      Chronological &middot; no algorithm
    </span>
  </div>

  <!-- Feed Stream -->
  {#if isLoadingFeed && feedItems.length === 0}
    <div class="card p-12 text-center text-sm text-[oklch(0.7107_0.0351_256.79)]">
      Loading @{activeHandle} feed…
    </div>
  {:else if feedError && feedItems.length === 0}
    <div class="card p-8 text-center space-y-3 border-rose-500/30">
      <p class="text-sm text-rose-300">{feedError}</p>
      <button type="button" class="btn-secondary text-xs cursor-pointer" onclick={loadFeed}>
        Retry
      </button>
    </div>
  {:else if filteredFeed.length === 0}
    <EmptyState
      title="No posts in this view"
      message="Try switching the filter tab or publish a new post above."
    />
  {:else}
    <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
      {#each filteredFeed as item (itemKey(item))}
        {@const isRepost = !!item.reason}
        {@const replyParent = !isRepost ? getReplyParentHandle(item) : null}
        {@const text = getPostText(item)}
        {@const createdAt = getPostCreatedAt(item)}
        {@const images = getPostImages(item)}
        {@const external = getPostExternal(item)}
        {@const quoted = getQuotedPost(item)}
        {@const postUrl = getBskyPostUrl(item.post.uri, item.post.author.handle)}
        {@const isOwnPost =
          !isRepost &&
          !!config &&
          item.post.author.handle.toLowerCase() === config.handle.toLowerCase()}

        <article
          class="card p-4 flex flex-col gap-2.5 {isRepost ? 'bg-[oklch(0.185_0.005_285.89)]' : ''}"
        >
          {#if isRepost}
            <div class="text-[11px] font-mono text-emerald-400/90 flex items-center gap-1.5">
              <span>&#x21BB;</span>
              <span>Reposted by @{activeHandle}</span>
            </div>
          {:else if replyParent}
            <div class="text-[11px] font-mono text-sky-400/80 flex items-center gap-1.5">
              <span>&#x21B5;</span>
              <span>Replying to @{replyParent}</span>
            </div>
          {/if}

          <div class="flex items-center justify-between gap-2 min-w-0">
            <div class="flex items-center gap-2.5 min-w-0">
              {#if item.post.author.avatar}
                <img
                  src={item.post.author.avatar}
                  alt={item.post.author.displayName || item.post.author.handle}
                  class="w-7 h-7 object-cover shrink-0 border border-[oklch(0.2739_0.0055_286.03)]"
                  loading="lazy"
                />
              {:else}
                <div
                  class="w-7 h-7 bg-white/10 grid place-items-center text-xs font-mono shrink-0"
                  aria-hidden="true"
                >
                  {(item.post.author.displayName || item.post.author.handle).charAt(0).toUpperCase()}
                </div>
              {/if}

              <div class="min-w-0">
                <div class="text-sm font-medium text-white truncate">
                  {item.post.author.displayName || item.post.author.handle}
                </div>
                <div class="text-[11px] font-mono text-[oklch(0.7107_0.0351_256.79)] truncate">
                  @{item.post.author.handle}
                </div>
              </div>
            </div>

            <time
              datetime={createdAt}
              title={new Date(createdAt).toLocaleString()}
              class="text-[11px] font-mono text-[oklch(0.60_0.02_256.79)] shrink-0"
            >
              {formatRelativeDate(createdAt)}
            </time>
          </div>

          {#if text}
            <p class="text-sm leading-relaxed text-[oklch(0.92_0.004_247.86)] whitespace-pre-wrap break-words">
              {text}
            </p>
          {/if}

          {#if images.length > 0}
            <div class="grid gap-1.5 {images.length === 1 ? 'grid-cols-1' : 'grid-cols-2'}">
              {#each images as img (img.fullsize)}
                <button
                  type="button"
                  class="block overflow-hidden border border-[oklch(0.2739_0.0055_286.03)] cursor-pointer bg-black/30"
                  onclick={() => (lightboxImage = { src: img.fullsize, alt: img.alt || 'Post image' })}
                  aria-label="Enlarge attachment"
                >
                  <img
                    src={img.thumb}
                    alt={img.alt || 'Post attachment'}
                    class="w-full {images.length === 1 ? 'max-h-64' : 'h-36'} object-cover hover:opacity-90 transition-opacity"
                    loading="lazy"
                  />
                </button>
              {/each}
            </div>
          {/if}

          {#if quoted}
            <div class="p-2.5 bg-[oklch(0.1408_0.0044_285.82)] border border-[oklch(0.2739_0.0055_286.03)] space-y-1">
              <div class="text-xs font-mono text-[oklch(0.7107_0.0351_256.79)] truncate">
                <span class="text-white font-sans font-medium">{quoted.authorName}</span>
                @{quoted.authorHandle}
              </div>
              <p class="text-xs text-[oklch(0.80_0.01_256.79)] line-clamp-3 whitespace-pre-wrap">
                {quoted.text}
              </p>
            </div>
          {/if}

          {#if external}
            <a
              href={external.uri}
              target="_blank"
              rel="noopener noreferrer"
              class="block border border-[oklch(0.2739_0.0055_286.03)] bg-[oklch(0.1408_0.0044_285.82)] hover:border-sky-500/40 transition-colors"
            >
              {#if external.thumb}
                <img
                  src={external.thumb}
                  alt=""
                  class="w-full h-32 object-cover border-b border-[oklch(0.2739_0.0055_286.03)]"
                  loading="lazy"
                />
              {/if}
              <div class="p-2.5 space-y-0.5">
                <div class="text-xs font-medium text-white line-clamp-1">{external.title}</div>
                {#if external.description}
                  <div class="text-[11px] text-[oklch(0.7107_0.0351_256.79)] line-clamp-2">
                    {external.description}
                  </div>
                {/if}
                <div class="text-[10px] font-mono text-[oklch(0.60_0.02_256.79)]">
                  {safeHostname(external.uri)}
                </div>
              </div>
            </a>
          {/if}

          <footer class="mt-auto pt-2 border-t border-[oklch(0.2739_0.0055_286.03)] flex items-center justify-between gap-2 text-[11px] font-mono text-[oklch(0.7107_0.0351_256.79)]">
            <div class="flex items-center gap-3 tabular-nums">
              <span title="Likes">&hearts; {item.post.likeCount ?? 0}</span>
              <span title="Reposts">&#x21BB; {item.post.repostCount ?? 0}</span>
              <span title="Replies">&#x21A9; {item.post.replyCount ?? 0}</span>
              {#if item.post.quoteCount}
                <span title="Quotes">&ldquo;{item.post.quoteCount}</span>
              {/if}
            </div>

            <div class="flex items-center gap-3">
              {#if isOwnPost}
                <button
                  type="button"
                  class="text-rose-400/80 hover:text-rose-300 cursor-pointer disabled:opacity-50"
                  onclick={() => handleDeletePost(item)}
                  disabled={deletingUri === item.post.uri}
                >
                  {deletingUri === item.post.uri ? 'Deleting…' : 'Delete'}
                </button>
              {/if}
              <a
                href={postUrl}
                target="_blank"
                rel="noopener noreferrer"
                class="hover:text-white"
              >
                bsky.app &#x2197;
              </a>
            </div>
          </footer>
        </article>
      {/each}
    </div>

    {#if hasMore}
      <div class="flex justify-center pt-2">
        <button
          type="button"
          class="btn-secondary text-xs cursor-pointer"
          onclick={loadMore}
          disabled={isLoadingMore}
        >
          {isLoadingMore ? 'Loading…' : 'Load More Posts'}
        </button>
      </div>
    {/if}
  {/if}
</div>

{#if lightboxImage}
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    class="fixed inset-0 z-[100] bg-black/90 flex items-center justify-center p-6"
    onclick={() => (lightboxImage = null)}
  >
    <div class="relative max-w-[90vw] max-h-[90vh]">
      <img
        src={lightboxImage.src}
        alt={lightboxImage.alt}
        class="max-w-full max-h-[88vh] border border-white/15"
      />
      <button
        type="button"
        class="absolute -top-9 right-0 text-white/80 hover:text-white text-2xl leading-none cursor-pointer"
        onclick={() => (lightboxImage = null)}
        aria-label="Close image"
      >
        &times;
      </button>
    </div>
  </div>
{/if}
