(() => {
  const link = document.getElementById('trip-link');
  if (!link) return;
  // Same KST timestamp per page and hotel landing as Trip.com banner SB19739155.
  const timestamp = new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString()
    .slice(2, 19).replace(/[-T:]/g, '');
  const url = new URL(link.dataset.url);
  url.searchParams.set('trip_sub1', timestamp);
  link.href = url.href;
  link.hidden = false;
})();
