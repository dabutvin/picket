import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ActivityIndicator, Alert, FlatList, Pressable, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { Image } from 'expo-image';
import { Ionicons } from '@expo/vector-icons';
import type { Api } from '../lib/api';
import type { Photo, PhotoStatus } from '../lib/types';
import { colors } from '../lib/theme';
import { captureTime, exifLine, heldBySignIn, megabytes } from '../lib/format';
import { chunk, groupByDay } from '../lib/days';
import { EXPORT_NOTE, saveToPhotos, sharePreview } from '../lib/export';
import { withRecent } from '../lib/recent';
import { useTabReselect } from '../lib/tabReselect';
import { hydrate, imageKey, needUrls, patch, peek, refresh, refreshSoon, subscribe, type Snapshot } from '../lib/photoStore';
import { LightroomBadge } from '../components/LightroomBadge';
import { Button } from '../components/Button';
import { ZoomableImage } from '../components/ZoomableImage';
import { Carousel } from '../components/Carousel';

const COLUMNS = 3;
const GAP = 6;
const POLL_MS = 2500;

/** Collapsed days per tab, kept across tab switches (each tab unmounts when another is shown). */
const collapsedByStatus = new Map<PhotoStatus, Set<string>>();

export interface GridHelpers {
  replace: (p: Photo) => void;
  replaceMany: (ps: Photo[]) => void;
  remove: (id: string) => void;
  removeMany: (ids: string[]) => void;
  close: () => void;
  reload: () => void;
}

export interface BarContext {
  items: Photo[];
  selected: Photo[];
  selecting: boolean;
  endSelecting: () => void;
  helpers: GridHelpers;
}

interface Props {
  api: Api;
  status: PhotoStatus;
  title: string;
  emptyText: string;
  /** Rendered under the enlarged photo; receives helpers to mutate the list. */
  renderActions: (photo: Photo, helpers: GridHelpers) => ReactNode;
  /** A bar under the grid. When given, "Select" (or a long press) turns thumbnails into a multi-select. */
  renderBar?: (ctx: BarContext) => ReactNode;
  /** Reload every few seconds while this holds (uploads in progress). */
  pollWhile?: (items: Photo[]) => boolean;
  /** Under the title, instead of the plain count. `count` is the tab's real total, not just what is loaded. */
  subtitle?: (items: Photo[], count: number) => string;
  /** Called with the previous and next list whenever it changes (a poll, an action, a send). */
  onItemsChange?: (prev: Photo[], next: Photo[]) => void;
  /** Next to a day's count in its header, e.g. "2 sending". */
  daySummary?: (items: Photo[]) => string;
  /** Under the title row, e.g. the Library's Sent / Skipped switch. */
  headerExtra?: ReactNode;
  /** Show each thumbnail's Lightroom state. Off for the Sent tab, where it says the same thing on every cell. */
  cellBadges?: boolean;
}

type Row =
  | { key: string; kind: 'day'; day: string; label: string; photos: Photo[]; collapsed: boolean }
  | { key: string; kind: 'row'; photos: Photo[] };

/**
 * Shared grid + detail view for the Picks, Sent and Skipped screens. Photos are grouped under
 * capture-day headers (oldest first, as the API lists them); tap a header to collapse the day
 * (or "Collapse all" / "Expand all" at the top for every day),
 * and in selection mode its circle selects or clears the whole day.
 */
export function PhotoGrid({ api, status, title, emptyText, renderActions, renderBar, pollWhile, subtitle, daySummary, onItemsChange, headerExtra, cellBadges = true }: Props) {
  const { width } = useWindowDimensions();
  /** This tab's list from the photo store: cached at once, then kept in step with the server. */
  const [snap, setSnap] = useState<Snapshot | undefined>(() => peek(api, status));
  /** The API's count, fetched only while the list is still incomplete. */
  const [total, setTotal] = useState<number | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [selected, setSelected] = useState<Photo | null>(null);
  const [selecting, setSelecting] = useState(false);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [collapsed, setCollapsed] = useState<Set<string>>(() => collapsedByStatus.get(status) ?? new Set());
  const [exporting, setExporting] = useState<'save' | 'share' | 'saved' | null>(null);
  /** The detail photo is zoomed: one finger pans it, so swiping to the next photo is off. */
  const [detailZoomed, setDetailZoomed] = useState(false);

  const items = useMemo(() => withRecent(status, snap?.items ?? []), [snap, status]);
  const complete = snap?.complete ?? false;
  const loading = !snap || (snap.syncing && snap.items.length === 0);

  /** Apply the change feed (`soon`: unless one just ran; `full`: reload this tab in full first). */
  const syncNow = useCallback(
    (quiet: boolean, how: 'soon' | 'now' | 'full' = 'now') =>
      (how === 'soon' ? refreshSoon(api, [status]) : refresh(api, [status], { full: how === 'full' })).catch((e: unknown) => {
        if (!quiet) Alert.alert(`Could not load ${title.toLowerCase()}`, e instanceof Error ? e.message : String(e));
      }),
    [api, status, title],
  );

  // Open from the cache (memory, else disk) and apply the change feed behind it.
  useEffect(() => {
    let alive = true;
    const unsubscribe = subscribe(api, status, (s) => alive && setSnap(s));
    void hydrate(api).then(() => {
      if (!alive) return;
      setSnap(peek(api, status));
      // Quiet when there is a list to show: a failed background refresh should not interrupt it.
      void syncNow(!!peek(api, status)?.items.length, 'soon');
    });
    return () => {
      alive = false;
      unsubscribe();
    };
  }, [api, status, syncNow]);

  // Until the whole list is in, the header shows the API's count rather than what has loaded.
  useEffect(() => {
    if (complete) return;
    let alive = true;
    api.stats().then((st) => alive && setTotal(st.photos[status]), () => undefined);
    return () => {
      alive = false;
    };
  }, [api, status, complete]);

  // While something is on its way to Lightroom, keep the states fresh (a sent photo leaves this tab).
  useEffect(() => {
    if (!pollWhile?.(items)) return;
    const t = setTimeout(() => void syncNow(true), POLL_MS);
    return () => clearTimeout(t);
  }, [items, pollWhile, syncNow]);

  // Tell the screen what changed (Picks counts what finished sending).
  const prevItems = useRef(items);
  useEffect(() => {
    if (prevItems.current !== items) onItemsChange?.(prevItems.current, items);
    prevItems.current = items;
  }, [items, onItemsChange]);

  // Drop selections that left the list (sent, skipped, un-picked).
  useEffect(() => {
    setPicked((s) => {
      const ids = new Set(items.map((p) => p.photoId));
      const next = new Set([...s].filter((id) => ids.has(id)));
      return next.size === s.size ? s : next;
    });
  }, [items]);

  // Edits go through the store, so the cached list (and the saved copy) changes with the screen.
  const helpers: GridHelpers = useMemo(
    () => ({
      replace: (p) => {
        patch(api, status, (list) => list.map((x) => (x.photoId === p.photoId ? p : x)));
        setSelected((s) => (s?.photoId === p.photoId ? p : s));
      },
      replaceMany: (ps) => {
        const by = new Map(ps.map((p) => [p.photoId, p]));
        patch(api, status, (list) => list.map((x) => by.get(x.photoId) ?? x));
        setSelected((s) => (s && by.get(s.photoId)) ?? s);
      },
      remove: (id) => {
        patch(api, status, (list) => list.filter((x) => x.photoId !== id));
        setSelected((s) => (s?.photoId === id ? null : s));
      },
      removeMany: (ids) => {
        const gone = new Set(ids);
        patch(api, status, (list) => list.filter((x) => !gone.has(x.photoId)));
        setSelected((s) => (s && gone.has(s.photoId) ? null : s));
      },
      close: () => {
        setSelected(null);
        setExporting(null);
        setDetailZoomed(false);
      },
      reload: () => void syncNow(true),
    }),
    [api, status, syncNow],
  );

  const endSelecting = () => {
    setSelecting(false);
    setPicked(new Set());
  };

  // Tapping this tab again: close the open photo, else leave selection mode, else scroll to the top.
  const list = useRef<FlatList<Row>>(null);
  useTabReselect(status === 'pick' ? 'picks' : 'library', () => {
    if (selected) setSelected(null);
    else if (selecting) endSelecting();
    else list.current?.scrollToOffset({ offset: 0, animated: true });
  });
  const toggle = (id: string) =>
    setPicked((s) => {
      const next = new Set(s);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const toggleDay = (photos: Photo[]) =>
    setPicked((s) => {
      const next = new Set(s);
      const all = photos.every((p) => next.has(p.photoId));
      for (const p of photos) if (all) next.delete(p.photoId);
      else next.add(p.photoId);
      return next;
    });
  const toggleCollapsed = (day: string) =>
    setCollapsed((s) => {
      const next = new Set(s);
      if (next.has(day)) next.delete(day);
      else next.add(day);
      collapsedByStatus.set(status, next);
      return next;
    });

  const cell = (width - 16 * 2 - GAP * (COLUMNS - 1)) / COLUMNS;
  // Whole list in: what is on screen is exact (and includes this session's moves). Otherwise the API's count.
  const countKnown = complete || total !== null;
  const count = complete ? items.length : Math.max(total ?? 0, items.length);
  const pickedItems = items.filter((p) => picked.has(p.photoId));
  // The detail view shows the store's current copy, so a refreshed URL reaches it.
  const shown = selected ? (items.find((p) => p.photoId === selected.photoId) ?? selected) : null;

  const days = useMemo(() => groupByDay(items), [items]);
  /** The detail view swipes through the tab in the grid's order (day by day, as the headers show). */
  const order = useMemo(() => days.flatMap((g) => g.items), [days]);
  const shownIndex = shown ? order.findIndex((p) => p.photoId === shown.photoId) : -1;
  // Any day open: the header collapses every day. All closed: it opens them again.
  const anyOpen = days.some((g) => !collapsed.has(g.key));
  const setAllCollapsed = (collapse: boolean) => {
    const next = new Set(collapse ? days.map((g) => g.key) : []);
    collapsedByStatus.set(status, next);
    setCollapsed(next);
  };

  const rows = useMemo<Row[]>(() => {
    const out: Row[] = [];
    for (const g of days) {
      const isCollapsed = collapsed.has(g.key);
      out.push({ key: `day-${g.key}`, kind: 'day', day: g.key, label: g.label, photos: g.items, collapsed: isCollapsed });
      if (!isCollapsed) for (const photos of chunk(g.items, COLUMNS)) out.push({ key: `row-${photos[0]!.photoId}`, kind: 'row', photos });
    }
    return out;
  }, [days, collapsed]);

  const renderThumb = (item: Photo) => {
    const isPicked = picked.has(item.photoId);
    return (
      <Pressable
        key={item.photoId}
        onPress={() => (selecting ? toggle(item.photoId) : setSelected(item))}
        onLongPress={
          renderBar
            ? () => {
                setSelecting(true);
                toggle(item.photoId);
              }
            : undefined
        }
        style={{ width: cell, height: cell }}
        testID={`thumb-${item.photoId}`}
      >
        <Image
          source={{ uri: item.thumbUrl, cacheKey: imageKey(item, 'thumb') }}
          onError={() => needUrls(api, item)}
          cachePolicy="memory-disk"
          recyclingKey={item.photoId} contentFit="cover" style={[styles.thumb, isPicked && styles.thumbPicked]} />
        {cellBadges && <LightroomBadge info={item.lightroom} compact />}
        {selecting && <View style={[styles.check, isPicked && styles.checkOn]}>{isPicked && <Ionicons name="checkmark" size={14} color={colors.onFill} />}</View>}
      </Pressable>
    );
  };

  const renderDay = (row: Extract<Row, { kind: 'day' }>) => {
    const allPicked = row.photos.every((p) => picked.has(p.photoId));
    const summary = daySummary?.(row.photos);
    return (
      <View style={styles.day}>
        <Pressable onPress={() => toggleCollapsed(row.day)} hitSlop={6} style={styles.dayToggle} testID={`day-${row.day}`}>
          <Ionicons name={row.collapsed ? 'chevron-forward' : 'chevron-down'} size={16} color={colors.muted} style={styles.chevron} />
          <Text style={styles.dayLabel}>{row.label}</Text>
          <Text style={styles.dayCount}>
            {row.photos.length}
            {summary ? ` · ${summary}` : ''}
          </Text>
        </Pressable>
        {selecting && (
          <Pressable onPress={() => toggleDay(row.photos)} hitSlop={8} testID={`day-select-${row.day}`}>
            <View style={[styles.check, styles.dayCheck, allPicked && styles.checkOn]}>{allPicked && <Ionicons name="checkmark" size={14} color={colors.onFill} />}</View>
          </Pressable>
        )}
      </View>
    );
  };

  return (
    <View style={styles.root}>
      <View style={styles.header}>
        <View style={styles.headerText}>
          <Text style={styles.title}>{title}</Text>
          <Text style={styles.subtitle}>
            {loading ? 'Loading…' : subtitle ? subtitle(items, count) : `${count}${countKnown ? '' : '+'}`}
          </Text>
        </View>
        <View style={styles.headerActions}>
          {days.length > 1 && (
            <Pressable
              onPress={() => setAllCollapsed(anyOpen)}
              hitSlop={8}
              style={({ pressed }) => [styles.iconAction, pressed && { opacity: 0.6 }]}
              accessibilityRole="button"
              accessibilityLabel={anyOpen ? 'Collapse all days' : 'Expand all days'}
              testID="grid-collapse-all"
            >
              <Ionicons name={anyOpen ? 'chevron-collapse' : 'chevron-expand'} size={18} color={colors.text} />
            </Pressable>
          )}
          {renderBar && items.length > 0 && (
            <Pressable onPress={() => (selecting ? endSelecting() : setSelecting(true))} hitSlop={8} testID="grid-select">
              <Text style={styles.headerAction}>{selecting ? 'Done' : 'Select'}</Text>
            </Pressable>
          )}
        </View>
      </View>
      {headerExtra}
      <FlatList
        ref={list}
        data={rows}
        keyExtractor={(r) => r.key}
        contentContainerStyle={styles.list}
        onRefresh={() => {
          setRefreshing(true);
          void syncNow(false, 'full').finally(() => setRefreshing(false));
        }}
        refreshing={refreshing}
        // Thousands of photos: render a few rows at a time and drop the ones far off screen.
        initialNumToRender={8}
        maxToRenderPerBatch={8}
        windowSize={7}
        removeClippedSubviews
        extraData={[picked, selecting]}
        ListEmptyComponent={loading ? <ActivityIndicator color={colors.accent} style={{ marginTop: 40 }} /> : <Text style={styles.empty}>{emptyText}</Text>}
        renderItem={({ item }) => (item.kind === 'day' ? renderDay(item) : <View style={styles.row}>{item.photos.map(renderThumb)}</View>)}
      />
      {renderBar && <View style={styles.bar}>{renderBar({ items, selected: pickedItems, selecting, endSelecting, helpers })}</View>}

      {shown && (
        <View style={styles.sheet}>
          <View style={styles.pager}>
            <Carousel
              items={shownIndex >= 0 ? order : [shown]}
              keyOf={(p) => p.photoId}
              index={Math.max(0, shownIndex)}
              enabled={!detailZoomed}
              onIndexChange={(i) => {
                const next = order[i];
                if (!next || next.photoId === shown.photoId) return;
                setSelected(next);
                setExporting(null);
                setDetailZoomed(false);
              }}
              renderItem={(p, active) => (
                <ZoomableImage
                  uri={p.previewUrl}
                  cacheKey={imageKey(p, 'preview')}
                  onError={() => needUrls(api, p)}
                  placeholder={p.thumbUrl}
                  style={styles.sheetImage}
                  onZoomChange={active ? setDetailZoomed : undefined}
                  testID={active ? 'detail-image' : undefined}
                />
              )}
            />
          </View>
          <View style={styles.metaRow}>
            <View style={styles.metaText}>
              <Text style={styles.fileName}>{shown.fileName}</Text>
              <Text style={styles.meta}>{[captureTime(shown.capturedAt), megabytes(shown.bytes)].filter(Boolean).join(' · ')}</Text>
              {!!exifLine(shown) && <Text style={styles.meta}>{exifLine(shown)}</Text>}
            </View>
            <LightroomBadge info={shown.lightroom} />
          </View>
          {shown.lightroom?.error && !heldBySignIn(shown) && <Text style={styles.error}>{shown.lightroom.error}</Text>}
          <View style={styles.exportRow}>
            <Button
              title={exporting === 'save' ? 'Saving…' : exporting === 'saved' ? 'Saved to Photos ✓' : 'Save to Photos'}
              color={colors.muted}
              style={styles.grow}
              disabled={exporting === 'save' || exporting === 'share'}
              testID="detail-save"
              onPress={() => {
                setExporting('save');
                saveToPhotos(shown).then(
                  (outcome) => {
                    if (outcome === 'denied') {
                      setExporting(null);
                      Alert.alert('No access to Photos', 'Allow Picket to add photos in Settings → Picket → Photos.');
                      return;
                    }
                    setExporting('saved');
                    setTimeout(() => setExporting(null), 2000);
                  },
                  (e: unknown) => {
                    setExporting(null);
                    Alert.alert('Could not save', e instanceof Error ? e.message : String(e));
                  },
                );
              }}
            />
            <Button
              title={exporting === 'share' ? 'Preparing…' : 'Share…'}
              color={colors.muted}
              style={styles.grow}
              disabled={exporting === 'save' || exporting === 'share'}
              testID="detail-share"
              onPress={() => {
                setExporting('share');
                sharePreview(shown)
                  .then((ok) => {
                    if (!ok) Alert.alert('Sharing is not available on this device');
                  })
                  .catch((e: unknown) => Alert.alert('Could not share', e instanceof Error ? e.message : String(e)))
                  .finally(() => setExporting(null));
              }}
            />
          </View>
          <Text style={styles.exportNote}>{EXPORT_NOTE}</Text>
          <View style={styles.sheetActions}>{renderActions(shown, helpers)}</View>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, padding: 16, gap: 12 },
  header: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-end' },
  headerText: { flex: 1 },
  title: { color: colors.text, fontSize: 24, fontWeight: '800' },
  subtitle: { color: colors.muted, fontSize: 12, marginTop: 2 },
  headerActions: { flexDirection: 'row', gap: 14, alignItems: 'center' },
  iconAction: { width: 32, height: 32, borderRadius: 16, backgroundColor: colors.raised, alignItems: 'center', justifyContent: 'center' },
  headerAction: { color: colors.accent, fontWeight: '600', paddingBottom: 4 },
  list: { flexGrow: 1, paddingBottom: 8 },
  day: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingTop: 10, paddingBottom: 8 },
  dayToggle: { flexDirection: 'row', alignItems: 'center', gap: 8, flex: 1 },
  chevron: { width: 16 },
  dayLabel: { color: colors.text, fontSize: 13, fontWeight: '700', textTransform: 'uppercase', letterSpacing: 1 },
  dayCount: { color: colors.muted, fontSize: 12 },
  dayCheck: { position: 'relative', top: 0, right: 0 },
  row: { flexDirection: 'row', gap: GAP, marginBottom: GAP },
  thumb: { flex: 1, borderRadius: 6, backgroundColor: colors.card },
  thumbPicked: { opacity: 0.6, borderWidth: 3, borderColor: colors.accent },
  check: {
    position: 'absolute',
    top: 6,
    right: 6,
    width: 22,
    height: 22,
    borderRadius: 11,
    borderWidth: 2,
    borderColor: '#fff',
    backgroundColor: 'rgba(0,0,0,0.35)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  checkOn: { backgroundColor: colors.accent, borderColor: colors.accent },
  empty: { color: colors.muted, textAlign: 'center', marginTop: 40, paddingHorizontal: 24, lineHeight: 20 },
  bar: { gap: 10 },
  sheet: { position: 'absolute', left: 0, right: 0, bottom: 0, top: 0, backgroundColor: colors.bg, padding: 16, gap: 12 },
  // Full width (out past the sheet's padding): the pager's pages are screen-wide and pad themselves.
  pager: { flex: 1, marginHorizontal: -16 },
  sheetImage: { flex: 1, borderRadius: 12, backgroundColor: colors.card },
  metaRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12 },
  metaText: { flex: 1, gap: 2 },
  fileName: { color: colors.text, fontWeight: '600' },
  meta: { color: colors.muted, fontSize: 12 },
  error: { color: colors.danger, fontSize: 12 },
  exportRow: { flexDirection: 'row', gap: 10 },
  grow: { flex: 1 },
  exportNote: { color: colors.muted, fontSize: 11, lineHeight: 15 },
  sheetActions: { gap: 10 },
});
