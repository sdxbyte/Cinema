export function upgradeHdImageUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl) return null;
  let url = rawUrl.trim();
  if (!url) return null;
  if (url.includes('commons.wikimedia.org/wiki/Special:FilePath/')) {
    url = url.replace(/([?&])width=\d+/i, '$1width=1280');
    if (!/[?&]width=/i.test(url)) {
      url += (url.includes('?') ? '&' : '?') + 'width=1280';
    }
  }
  if (url.includes('m.media-amazon.com/images/')) {
    url = url.replace(/\._V1_.*\.(jpe?g|png|webp)$/i, '._V1_SX1000.$1');
  }
  if (url.includes('static.tvmaze.com/uploads/images/medium_portrait/')) {
    url = url.replace('/medium_portrait/', '/original_untouched/');
  }
  if (/image\.tmdb\.org\/t\/p\/w\d+\//i.test(url)) {
    url = url.replace(/\/t\/p\/w\d+\//i, '/t/p/original/');
  }
  return url;
}
