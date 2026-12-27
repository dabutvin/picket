import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Alert, StyleSheet, Text, View } from 'react-native';
import type { Api } from '../lib/api';
import type { Photo } from '../lib/types';
import { colors } from '../lib/theme';
import { heldBySignIn, onItsWay } from '../lib/format';
import { useLightroomConnection } from '../lib/lightroomConnection';
import { noteDecision, notePhoto } from '../lib/recent';
import { Button } from '../components/Button';
import { PhotoGrid, type GridHelpers } from './PhotoGrid';

const fail = (what: string) => (e: unknown) => Alert.alert(what, e instanceof Error ? e.message : String(e));
const SEND_CHUNK = 100; // the API's per-call cap
const SENT_NOTICE_MS = 6000;

const sending = (items: Photo[]) => items.some(onItsWay);

/** What a pick looks like the instant Send is tapped, before the server answers. */
const queuedNow = (p: Photo): Photo => ({
  ...p,
  lightroomStatus: 'queued',
  lightroom: { ...p.lightroom, status: 'queued', updatedAt: new Date().toISOString(), error: undefined, reason: undefined },
});

/**
 * Everything flicked up in Review, waiting to go to Lightroom. Nothing uploads until you
 * say so: send everything, or select a few. A photo leaves this tab once Lightroom has it
 * (it moves to Sent) or when you skip it or send it back to Review.
 */
export function PicksScreen({ api }: { api: Api }) {
  const [busy, setBusy] = useState(false);
  const [sentCount, setSentCount] = useState(0);
  /** Photos the sign-in held back; a change means the connection is worth asking about again. */
  const [held, setHeld] = useState(0);
  const { view: lightroom, connecting, connect } = useLightroomConnection(api, held);
  const signedOut = !!lightroom && (!lightroom.connected || !!lightroom.needsReconnect);
  const sentTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Photos that were on their way and are no longer on this tab have reached Lightroom.
  const onItemsChange = useCallback((prev: Photo[], next: Photo[]) => {
    setHeld(next.filter(heldBySignIn).length);
    const ids = new Set(next.map((p) => p.photoId));
    const done = prev.filter((p) => onItsWay(p) && !ids.has(p.photoId)).length;
    if (!done) return;
    setSentCount((n) => n + done);
    if (sentTimer.current) clearTimeout(sentTimer.current);
    sentTimer.current = setTimeout(() => setSentCount(0), SENT_NOTICE_MS);
  }, []);
  useEffect(() => () => {
    if (sentTimer.current) clearTimeout(sentTimer.current);
  }, []);

  const sendPhotos = useCallback(
    async (photos: Photo[], helpers: GridHelpers) => {
      setBusy(true);
      helpers.replaceMany(photos.map(queuedNow)); // show it before the server says so
      try {
        const ids = photos.map((p) => p.photoId);
        for (let i = 0; i < ids.length; i += SEND_CHUNK) {
          const r = await api.sendMany({ photoIds: ids.slice(i, i + SEND_CHUNK) });
          r.photos.forEach(notePhoto);
          helpers.replaceMany(r.photos);
        }
      } catch (e) {
        fail('Could not send to Lightroom')(e);
        helpers.reload();
      } finally {
        setBusy(false);
      }
    },
    [api],
  );

  const sendAll = useCallback(
    async (items: Photo[], helpers: GridHelpers) => {
      setBusy(true);
      helpers.replaceMany(items.filter((p) => !onItsWay(p)).map(queuedNow));
      try {
        const r = await api.sendMany({ all: true });
        r.photos.forEach(notePhoto);
        helpers.replaceMany(r.photos);
        helpers.reload(); // picks beyond the loaded page were queued too
      } catch (e) {
        fail('Could not send to Lightroom')(e);
        helpers.reload();
      } finally {
        setBusy(false);
      }
    },
    [api],
  );

  const skipPhotos = (photos: Photo[], helpers: GridHelpers, then: () => void) => {
    const ids = photos.map((p) => p.photoId);
    Alert.alert(`Move ${ids.length === 1 ? 'this photo' : `${ids.length} photos`} to Skipped?`, 'Nothing is deleted; you can make it a pick again from Library → Skipped.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Move',
        onPress: () => {
          photos.forEach((p) => noteDecision(p, 'reject'));
          helpers.removeMany(ids);
          then();
          Promise.all(ids.map((id) => api.decide(id, 'reject'))).catch(fail('Could not update'));
        },
      },
    ]);
  };

  /** Takes the place of Send while Adobe refuses the sign-in: one message instead of a failure on every photo. */
  const reconnect = (waiting: number) => {
    const again = !!lightroom?.connected;
    const photos = waiting === 1 ? '1 pick is' : `${waiting} picks are`;
    return (
      <View style={styles.reconnect} testID="picks-reconnect-card">
        <Text style={styles.reconnectTitle}>{again ? 'Lightroom needs you to sign in again' : 'Lightroom is not connected'}</Text>
        <Text style={styles.reconnectText}>
          {again ? 'Adobe no longer accepts the saved sign-in. ' : ''}
          {waiting ? `${photos} safe here. ${again ? 'Reconnect' : 'Connect'}, then send.` : ''}
        </Text>
        <Button
          title={connecting ? 'Waiting for Adobe…' : again ? 'Reconnect Lightroom' : 'Connect Lightroom'}
          color={colors.accent}
          variant="filled"
          disabled={connecting}
          onPress={() => void connect()}
          testID="picks-reconnect"
        />
      </View>
    );
  };

  const progress = (items: Photo[]) => {
    const uploading = items.filter((p) => p.lightroom?.status === 'uploading').length;
    const queued = items.filter((p) => p.lightroom?.status === 'queued').length;
    if (!uploading && !queued && !sentCount) return null;
    return (
      <View style={styles.progress} testID="picks-progress">
        {uploading + queued > 0 ? (
          <>
            <ActivityIndicator size="small" color={colors.accent} />
            <Text style={styles.progressText}>
              {uploading ? `Sending ${uploading} to Lightroom` : 'Waiting for the uploader'}
              {queued ? ` · ${queued} queued` : ''}
              {sentCount ? ` · ${sentCount} done` : ''}
            </Text>
          </>
        ) : (
          <Text style={[styles.progressText, { color: colors.accent }]}>✓ {sentCount} sent to Lightroom</Text>
        )}
      </View>
    );
  };

  return (
    <PhotoGrid
      api={api}
      status="pick"
      title="Picks"
      emptyText="Flick a photo up in Review and it waits here until you send it to Lightroom."
      subtitle={(items, count) => {
        const inFlight = items.filter(onItsWay).length;
        const waiting = count - inFlight;
        return [`${waiting} waiting`, inFlight ? `${inFlight} sending` : ''].filter(Boolean).join(' · ');
      }}
      pollWhile={sending}
      onItemsChange={onItemsChange}
      daySummary={(items) => {
        const inFlight = items.filter(onItsWay).length;
        const failed = items.filter((p) => p.lightroom?.status === 'failed' && !heldBySignIn(p)).length;
        return [inFlight ? `${inFlight} sending` : '', failed ? `${failed} failed` : ''].filter(Boolean).join(' · ');
      }}
      renderBar={({ items, selected, selecting, endSelecting, helpers }) => {
        if (selecting) {
          const sendable = selected.filter((p) => !onItsWay(p));
          return (
            <>
              {progress(items)}
              {signedOut ? reconnect(items.filter((p) => !onItsWay(p)).length) : <Button
                title={busy ? 'Sending…' : sendable.length ? `Send ${sendable.length} to Lightroom` : 'Select photos to send'}
                color={colors.accent}
                variant="filled"
                disabled={busy || !sendable.length}
                onPress={() => void sendPhotos(sendable, helpers).then(endSelecting)}
              />}
              <Button
                title={selected.length ? `Move ${selected.length} to Skipped` : 'Move to Skipped'}
                color={colors.muted}
                disabled={busy || !selected.length}
                onPress={() => skipPhotos(selected, helpers, endSelecting)}
              />
            </>
          );
        }
        const waiting = items.filter((p) => !onItsWay(p)).length;
        if (!items.length && !sentCount) return null;
        if (signedOut && waiting) return reconnect(waiting);
        return (
          <>
            {progress(items)}
            {items.length > 0 && (
              <>
                <Button
                  title={busy ? 'Sending…' : waiting ? `Send all ${waiting} to Lightroom` : 'Everything is on its way'}
                  color={colors.accent}
                  variant="filled"
                  disabled={busy || !waiting}
                  onPress={() => void sendAll(items, helpers)}
                  testID="picks-send-all"
                />
                <Text style={styles.hint}>Long-press a photo to send or skip just a few.</Text>
              </>
            )}
          </>
        );
      }}
      renderActions={(photo, helpers) => {
        const lr = photo.lightroom?.status;
        const sendTitle = heldBySignIn(photo) ? 'Send to Lightroom' : lr === 'failed' ? 'Retry upload' : lr === 'queued' ? 'Send again' : lr === 'uploading' ? 'Uploading…' : 'Send to Lightroom';
        return (
          <>
            {signedOut && !onItsWay(photo) ? <Button title={connecting ? 'Waiting for Adobe…' : 'Connect Lightroom to send'} color={colors.accent} variant="filled" disabled={connecting} onPress={() => void connect()} testID="picks-reconnect-one" /> : <Button
              title={sendTitle}
              color={colors.accent}
              variant="filled"
              disabled={lr === 'uploading'}
              onPress={() => {
                helpers.replace(queuedNow(photo));
                api.sendOne(photo.photoId).then(
                  (p) => {
                    notePhoto(p);
                    helpers.replace(p);
                  },
                  (e: unknown) => {
                    helpers.replace(photo);
                    fail('Could not send')(e);
                  },
                );
              }}
              testID="picks-send-one"
            />}
            <View style={styles.row}>
              <Button title="Move to Skipped" color={colors.muted} style={styles.grow} onPress={() => skipPhotos([photo], helpers, helpers.close)} testID="picks-move-to-skipped" />
              <Button title="Close" color={colors.muted} onPress={helpers.close} testID="detail-close" />
            </View>
          </>
        );
      }}
    />
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', gap: 10, alignItems: 'center' },
  grow: { flex: 1 },
  reconnect: { gap: 8, padding: 14, borderRadius: 12, borderWidth: 1, borderColor: colors.danger, backgroundColor: colors.card },
  reconnectTitle: { color: colors.text, fontSize: 15, fontWeight: '700' },
  reconnectText: { color: colors.muted, fontSize: 13, lineHeight: 18 },
  hint: { color: colors.muted, fontSize: 12, textAlign: 'center' },
  progress: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 2 },
  progressText: { color: colors.text, fontSize: 13, fontWeight: '600' },
});
