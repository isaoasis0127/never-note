"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import {
  collection,
  doc,
  getDoc,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  updateDoc,
  deleteDoc,
  setDoc,
  addDoc,
  arrayUnion,
  arrayRemove,
  deleteField,
} from "firebase/firestore";
import { ref, onDisconnect, onValue, remove, set } from "firebase/database";
import { ref as storageRef, uploadBytes, getDownloadURL, deleteObject } from "firebase/storage";
import { db, rtdb, storage } from "@/lib/firebase";
import { isValidWorkspaceCode } from "@/lib/workspaceCode";
import { addRecentWorkspace, getLastVisitedAt } from "@/lib/recentWorkspaces";
import { MAX_ATTACHMENT_SIZE, MAX_ATTACHMENTS_PER_NOTE, formatFileSize, attachmentStoragePath } from "@/lib/attachments";
import { makeNoteLink, extractLinkTokens, findBacklinks } from "@/lib/noteLinks";
import {
  generateShareToken,
  makeShareUrl,
  writeShareDoc,
  uploadFileToShare,
  reconcileSharedFiles,
  deleteShare,
} from "@/lib/shares";
import GiraffeLogo from "@/components/GiraffeLogo";

const AUTOSAVE_DELAY_MS = 600;

const linkChipStyle = {
  border: "1px solid rgba(44,24,16,0.15)",
  background: "var(--cream)",
  borderRadius: 6,
  padding: "4px 10px",
  fontSize: 12,
  color: "var(--dark-brown)",
  fontWeight: 600,
};

export default function WorkspaceClient() {
  const pathname = usePathname();
  const router = useRouter();
  const searchParams = useSearchParams();

  // The prebuilt static page is served for every /workspace/<code>
  // URL (see netlify.toml), so the real code is read from the
  // browser's URL rather than the route param.
  const code = useMemo(() => {
    const parts = pathname.split("/").filter(Boolean);
    return parts[1] ? decodeURIComponent(parts[1]).toUpperCase() : "";
  }, [pathname]);

  const [notes, setNotes] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  const [searchTerm, setSearchTerm] = useState("");
  const [onlineCount, setOnlineCount] = useState(1);
  const [loading, setLoading] = useState(true);
  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const [saveState, setSaveState] = useState("idle"); // idle | saving | saved
  const [uploadingCount, setUploadingCount] = useState(0);
  const [attachmentError, setAttachmentError] = useState("");
  const [linkCopied, setLinkCopied] = useState(false);
  const [shareUrlCopied, setShareUrlCopied] = useState(false);
  const [crossWorkspaceTitles, setCrossWorkspaceTitles] = useState({});
  const [previousVisitAt, setPreviousVisitAt] = useState(null);
  const [showTrash, setShowTrash] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [shareBusy, setShareBusy] = useState(false);
  const [shareError, setShareError] = useState("");
  const [shareNotice, setShareNotice] = useState("");

  const saveTimer = useRef(null);
  const skipNextRemoteSync = useRef(false);
  const isProgrammaticChange = useRef(false);
  const fileInputRef = useRef(null);
  const autoOpenedRef = useRef(false);

  useEffect(() => {
    if (!code || !isValidWorkspaceCode(code)) return;

    const notesQuery = query(collection(db, "workspaces", code, "notes"), orderBy("updatedAt", "desc"));
    const unsubscribe = onSnapshot(notesQuery, (snapshot) => {
      const list = snapshot.docs.map((d) => ({ id: d.id, ...d.data() }));
      setNotes(list);
      setLoading(false);
    });

    return () => unsubscribe();
  }, [code]);

  // Marks this workspace as "visited now" both on arrival and on
  // departure. The landing page's recent-workspaces list compares a
  // workspace's latest note activity against this timestamp to show
  // a "new activity" indicator. Updating again on departure (rather
  // than only on arrival) means edits made during THIS visit — by
  // this user or a collaborator watching it happen live — aren't
  // misreported as "new" the next time the list is shown.
  //
  // The value read here (before it gets overwritten) is also what
  // the sidebar note list compares each note's createdAt/updatedAt
  // against, to badge notes as "new" or "updated" since last time.
  useEffect(() => {
    if (!code || !isValidWorkspaceCode(code)) return;
    setPreviousVisitAt(getLastVisitedAt(code));
    addRecentWorkspace(code);
    return () => {
      addRecentWorkspace(code);
    };
  }, [code]);

  // Cross-workspace links navigate here with ?open=<noteId>. Once the
  // notes list has loaded, select that note automatically (only once
  // per page load, so switching notes afterward doesn't keep
  // re-triggering this from a stale query param).
  useEffect(() => {
    if (autoOpenedRef.current || loading) return;
    const openId = searchParams.get("open");
    if (openId && notes.some((n) => n.id === openId)) {
      setSelectedId(openId);
      autoOpenedRef.current = true;
    }
  }, [loading, notes, searchParams]);

  // Presence: register this tab, remove it automatically on
  // disconnect, and count everyone currently registered.
  useEffect(() => {
    if (!code || !isValidWorkspaceCode(code)) return;

    const sessionId = Math.random().toString(36).slice(2);
    const presenceRef = ref(rtdb, `presence/${code}/${sessionId}`);

    set(presenceRef, { online: true, ts: Date.now() });
    onDisconnect(presenceRef).remove();

    const roomRef = ref(rtdb, `presence/${code}`);
    const unsubscribe = onValue(roomRef, (snap) => {
      const val = snap.val() || {};
      setOnlineCount(Object.keys(val).length || 1);
    });

    return () => {
      unsubscribe();
      remove(presenceRef);
    };
  }, [code]);

  const selectedNote = notes.find((n) => n.id === selectedId) || null;

  // Autosave timers fire later than the render that scheduled them;
  // this lets them read the note's CURRENT share state (token and
  // shared files) rather than whatever it was when the timer was set.
  const selectedNoteRef = useRef(null);
  selectedNoteRef.current = selectedNote;

  // The share panel belongs to one note — close it (and clear its
  // messages) when switching to another.
  useEffect(() => {
    setShareOpen(false);
    setShareError("");
    setShareNotice("");
  }, [selectedId]);

  const outgoingTokens = useMemo(() => {
    if (!selectedId) return [];
    return extractLinkTokens(content).filter((t) => {
      const isSameWorkspace = t.code === null || t.code === code;
      return !(isSameWorkspace && t.noteId === selectedId); // exclude self-links
    });
  }, [content, selectedId, code]);

  const sameWorkspaceOutgoing = useMemo(
    () =>
      outgoingTokens
        .filter((t) => t.code === null || t.code === code)
        .map((t) => notes.find((n) => n.id === t.noteId))
        .filter(Boolean),
    [outgoingTokens, notes, code]
  );

  const crossWorkspaceOutgoing = useMemo(() => outgoingTokens.filter((t) => t.code && t.code !== code), [outgoingTokens]);

  // Cross-workspace link targets live in a workspace we haven't
  // loaded, so their titles have to be fetched individually rather
  // than looked up in the local `notes` array.
  useEffect(() => {
    crossWorkspaceOutgoing.forEach(async (t) => {
      const key = `${t.code}:${t.noteId}`;
      if (key in crossWorkspaceTitles) return;
      setCrossWorkspaceTitles((prev) => ({ ...prev, [key]: "loading" }));
      try {
        const snap = await getDoc(doc(db, "workspaces", t.code, "notes", t.noteId));
        setCrossWorkspaceTitles((prev) => ({
          ...prev,
          [key]: snap.exists() ? snap.data().title || "無題のノート" : null,
        }));
      } catch {
        setCrossWorkspaceTitles((prev) => ({ ...prev, [key]: null }));
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [crossWorkspaceOutgoing]);

  const backlinks = useMemo(() => {
    if (!selectedId) return [];
    return findBacklinks(notes, code, selectedId);
  }, [notes, selectedId, code]);

  // "New" if created since the last visit; "updated" if it already
  // existed but changed since then. Skips the note currently open —
  // seeing a badge on the thing you're actively editing is just
  // noise, not useful information.
  function getNoteBadge(note) {
    if (previousVisitAt === null || note.id === selectedId) return null;
    const createdMillis = note.createdAt?.toMillis ? note.createdAt.toMillis() : null;
    const updatedMillis = note.updatedAt?.toMillis ? note.updatedAt.toMillis() : null;
    if (createdMillis && createdMillis > previousVisitAt) return "new";
    if (updatedMillis && updatedMillis > previousVisitAt) return "updated";
    return null;
  }

  // Switching notes should ALWAYS load the newly selected note's
  // content immediately — it must never be blocked by
  // skipNextRemoteSync, which exists only to suppress the echo of
  // our own save arriving back through onSnapshot while the user
  // stays on the SAME note. Conflating the two (as a single effect
  // keyed on selectedId + title + content used to do) caused an
  // intermittent bug: if you switched notes right as your own
  // pending autosave for the previous note landed, the skip flag
  // would eat the sync meant for the new note, leaving the editor
  // showing stale content.
  useEffect(() => {
    if (!selectedNote) return;
    isProgrammaticChange.current = true;
    setTitle(selectedNote.title || "");
    setContent(selectedNote.content || "");
    skipNextRemoteSync.current = false;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId]);

  // Same note, but its Firestore data changed — either someone else
  // edited it, or it's the echo of our own save. Skip exactly one
  // such sync right after we write, so it doesn't clobber whatever
  // the user has typed since.
  useEffect(() => {
    if (!selectedId || !selectedNote) return;
    if (skipNextRemoteSync.current) {
      skipNextRemoteSync.current = false;
      return;
    }
    isProgrammaticChange.current = true;
    setTitle(selectedNote.title || "");
    setContent(selectedNote.content || "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedNote?.title, selectedNote?.content]);

  useEffect(() => {
    if (!selectedId) return;
    // title/content just changed because we programmatically loaded
    // a note (switch, or a remote update syncing in) rather than the
    // user typing — don't treat that as an edit to autosave. This
    // used to fire on every note switch, causing a spurious "saving"
    // flicker and an unnecessary Firestore write each time.
    if (isProgrammaticChange.current) {
      isProgrammaticChange.current = false;
      return;
    }
    setSaveState("saving");
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(async () => {
      skipNextRemoteSync.current = true;
      await updateDoc(doc(db, "workspaces", code, "notes", selectedId), {
        title,
        content,
        updatedAt: serverTimestamp(),
      });
      // If this note is shared, keep the public copy current. Any
      // collaborator's client does this, not just whoever shared it,
      // because the share token lives on the note itself.
      const live = selectedNoteRef.current;
      if (live && live.id === selectedId && live.shareToken) {
        try {
          await writeShareDoc(live.shareToken, { title, content, sharedFiles: live.sharedFiles });
        } catch (err) {
          // The note itself saved; the next edit will retry the share copy.
        }
      }
      setSaveState("saved");
    }, AUTOSAVE_DELAY_MS);
    return () => clearTimeout(saveTimer.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [title, content]);

  async function handleNewNote() {
    const docRef = await addDoc(collection(db, "workspaces", code, "notes"), {
      title: "無題のノート",
      content: "",
      pinned: false,
      attachments: [],
      trashed: false,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    setSelectedId(docRef.id);
  }

  // Moves a note to the trash rather than deleting it outright — no
  // confirm dialog needed since this step is reversible (see
  // handleRestoreNote / handlePermanentDelete below).
  async function handleDelete(noteId) {
    // A trashed note must not stay publicly readable, so end any
    // share first. If that fails, don't trash — otherwise the note
    // would vanish from the list while its public link stayed live.
    const target = notes.find((n) => n.id === noteId);
    if (target?.shareToken) {
      try {
        await stopSharing(target);
      } catch (err) {
        window.alert("共有の停止に失敗したため、ゴミ箱に移動できませんでした。もう一度お試しください。");
        return;
      }
    }
    await updateDoc(doc(db, "workspaces", code, "notes", noteId), {
      trashed: true,
      trashedAt: serverTimestamp(),
    });
    if (selectedId === noteId) setSelectedId(null);
  }

  async function handleRestoreNote(noteId) {
    await updateDoc(doc(db, "workspaces", code, "notes", noteId), {
      trashed: false,
    });
  }

  // The actual, irreversible delete — only reachable from the trash
  // view, with its own confirmation.
  async function handlePermanentDelete(noteId) {
    if (!window.confirm("完全に削除しますか？この操作は元に戻せません。添付ファイルも削除されます。")) return;
    const note = notes.find((n) => n.id === noteId);
    // Best-effort cleanup: Storage files aren't automatically removed
    // when a Firestore doc is deleted, so remove them explicitly.
    // Failures here shouldn't block deleting the note itself.
    if (note?.attachments?.length) {
      await Promise.allSettled(note.attachments.map((a) => deleteObject(storageRef(storage, a.path))));
    }
    if (note?.shareToken) {
      // Normally already ended when the note was trashed.
      await Promise.allSettled([deleteShare(note.shareToken, note.sharedFiles)]);
    }
    await deleteDoc(doc(db, "workspaces", code, "notes", noteId));
    if (selectedId === noteId) setSelectedId(null);
  }

  async function handleFilesSelected(fileList) {
    setAttachmentError("");
    const files = Array.from(fileList || []);
    if (!files.length || !selectedNote) return;

    const currentCount = selectedNote.attachments?.length || 0;
    if (currentCount + files.length > MAX_ATTACHMENTS_PER_NOTE) {
      setAttachmentError(`添付ファイルは1ノートあたり最大${MAX_ATTACHMENTS_PER_NOTE}個までです。`);
      return;
    }

    const oversized = files.find((f) => f.size > MAX_ATTACHMENT_SIZE);
    if (oversized) {
      setAttachmentError(`「${oversized.name}」は${formatFileSize(MAX_ATTACHMENT_SIZE)}を超えているため添付できません。`);
      return;
    }

    setUploadingCount(files.length);
    const shareToken = selectedNote.shareToken || null;
    let sharedList = [...(selectedNote.sharedFiles || [])];
    let shareCopyFailed = false;
    try {
      for (const file of files) {
        const path = attachmentStoragePath(code, selectedNote.id, file.name);
        const fileRef = storageRef(storage, path);
        await uploadBytes(fileRef, file, { contentType: file.type || "application/octet-stream" });
        const url = await getDownloadURL(fileRef);
        await updateDoc(doc(db, "workspaces", code, "notes", selectedNote.id), {
          attachments: arrayUnion({
            name: file.name,
            path,
            url,
            size: file.size,
            contentType: file.type || "application/octet-stream",
          }),
          updatedAt: serverTimestamp(),
        });

        // Shared note: also put this file in the public copy. We
        // already hold the File, so no download (and no CORS) needed.
        if (shareToken) {
          try {
            const entry = await uploadFileToShare(shareToken, file, path);
            sharedList = [...sharedList, entry];
            await updateDoc(doc(db, "workspaces", code, "notes", selectedNote.id), { sharedFiles: sharedList });
            await writeShareDoc(shareToken, { title, content, sharedFiles: sharedList });
          } catch (err) {
            shareCopyFailed = true;
          }
        }
      }
      if (shareCopyFailed) {
        setAttachmentError("添付は保存できましたが、共有用のコピーに失敗しました。共有パネルから再試行できます。");
      }
    } catch (err) {
      setAttachmentError("アップロードに失敗しました。もう一度お試しください。");
    } finally {
      setUploadingCount(0);
    }
  }

  // Lets people paste a screenshot (or any copied image) directly
  // into the note body instead of going through the file picker.
  // The image still isn't rendered mid-text (that would need a rich
  // text editor instead of a plain <textarea>) — it's uploaded as an
  // attachment and shown as a thumbnail with the others.
  function handleTextareaPaste(e) {
    const items = e.clipboardData?.items;
    if (!items) return;
    const imageItem = Array.from(items).find((item) => item.type.startsWith("image/"));
    if (!imageItem) return; // no image on the clipboard — let normal text paste happen
    const blob = imageItem.getAsFile();
    if (!blob) return;
    e.preventDefault();
    const ext = imageItem.type.split("/")[1] || "png";
    const file = new File([blob], `pasted-image-${Date.now()}.${ext}`, { type: imageItem.type });
    handleFilesSelected([file]);
  }

  async function handleRemoveAttachment(attachment) {
    if (!selectedNote) return;
    try {
      await deleteObject(storageRef(storage, attachment.path));
    } catch (err) {
      // File may already be gone from Storage; still remove the
      // reference from Firestore so the UI doesn't show a dead link.
    }
    await updateDoc(doc(db, "workspaces", code, "notes", selectedNote.id), {
      attachments: arrayRemove(attachment),
      updatedAt: serverTimestamp(),
    });

    if (selectedNote.shareToken) {
      const current = selectedNote.sharedFiles || [];
      const entry = current.find((f) => f.src === attachment.path);
      if (entry) {
        try {
          await deleteObject(storageRef(storage, entry.path));
        } catch (err) {
          // already gone
        }
        const next = current.filter((f) => f.src !== attachment.path);
        try {
          await updateDoc(doc(db, "workspaces", code, "notes", selectedNote.id), { sharedFiles: next });
          await writeShareDoc(selectedNote.shareToken, { title, content, sharedFiles: next });
        } catch (err) {
          // The next autosave will rewrite the public copy.
        }
      }
    }
  }

  async function togglePin(note) {
    await updateDoc(doc(db, "workspaces", code, "notes", note.id), {
      pinned: !note.pinned,
    });
  }

  async function handleCopyLink(note) {
    try {
      await navigator.clipboard.writeText(makeNoteLink(code, note.id));
      setLinkCopied(true);
      setTimeout(() => setLinkCopied(false), 1500);
    } catch (err) {
      window.prompt("コピーできませんでした。以下を手動でコピーしてください:", makeNoteLink(code, note.id));
    }
  }

  async function handleCopyShareUrl(note) {
    const url = makeShareUrl(window.location.origin, note.shareToken);
    try {
      await navigator.clipboard.writeText(url);
      setShareUrlCopied(true);
      setTimeout(() => setShareUrlCopied(false), 1500);
    } catch (err) {
      window.prompt("コピーできませんでした。以下を手動でコピーしてください:", url);
    }
  }

  function describeFailedCopies(failed) {
    return `添付ファイル${failed.length}件を共有用にコピーできませんでした。本文と、コピーできた添付は共有されています。ストレージのCORS設定が未完了の可能性があります（README「添付ファイルを共有に含めるための設定」）。`;
  }

  // Publishes a copy of this note under a fresh random token. The
  // note itself stores the token and the list of copied files, so any
  // collaborator's client can keep the copy up to date (or end the
  // share) later.
  async function handleStartShare() {
    if (!selectedNote || shareBusy) return;
    setShareBusy(true);
    setShareError("");
    setShareNotice("");
    const token = generateShareToken();
    let files = [];
    try {
      const result = await reconcileSharedFiles(token, selectedNote.attachments || [], []);
      files = result.files;
      await writeShareDoc(token, { title, content, sharedFiles: files });
      await updateDoc(doc(db, "workspaces", code, "notes", selectedNote.id), {
        shareToken: token,
        sharedFiles: files,
      });
      if (result.failed.length) setShareNotice(describeFailedCopies(result.failed));
    } catch (err) {
      await Promise.allSettled([deleteShare(token, files)]); // don't leave a half-made share behind
      setShareError("共有リンクを作成できませんでした。もう一度お試しください。");
    } finally {
      setShareBusy(false);
    }
  }

  // Retries copying attachments that are not part of the share yet.
  async function handleRetryShareFiles() {
    if (!selectedNote?.shareToken || shareBusy) return;
    setShareBusy(true);
    setShareError("");
    setShareNotice("");
    try {
      const { files, failed } = await reconcileSharedFiles(
        selectedNote.shareToken,
        selectedNote.attachments || [],
        selectedNote.sharedFiles || []
      );
      await updateDoc(doc(db, "workspaces", code, "notes", selectedNote.id), { sharedFiles: files });
      await writeShareDoc(selectedNote.shareToken, { title, content, sharedFiles: files });
      if (failed.length) setShareNotice(describeFailedCopies(failed));
    } catch (err) {
      setShareError("共有用のコピーに失敗しました。もう一度お試しください。");
    } finally {
      setShareBusy(false);
    }
  }

  // Revokes the link: removes the public copy and its files, then
  // clears the share fields on the note. Anyone who still has the
  // link just sees "共有が終了しました".
  async function stopSharing(note) {
    await deleteShare(note.shareToken, note.sharedFiles);
    await updateDoc(doc(db, "workspaces", code, "notes", note.id), {
      shareToken: deleteField(),
      sharedFiles: deleteField(),
    });
  }

  async function handleStopShare() {
    if (!selectedNote?.shareToken || shareBusy) return;
    if (!window.confirm("このノートの共有を停止しますか？共有リンクは使えなくなります。")) return;
    setShareBusy(true);
    setShareError("");
    setShareNotice("");
    try {
      await stopSharing(selectedNote);
      setShareOpen(false);
    } catch (err) {
      setShareError("共有を停止できませんでした。もう一度お試しください。");
    } finally {
      setShareBusy(false);
    }
  }

  function handleLeave() {
    router.push("/");
  }

  const trashedNotes = notes.filter((n) => n.trashed);

  const filtered = notes
    .filter((n) => !n.trashed)
    .filter((n) => {
      if (!searchTerm.trim()) return true;
      const t = searchTerm.toLowerCase();
      return (n.title || "").toLowerCase().includes(t) || (n.content || "").toLowerCase().includes(t);
    })
    .sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0));

  if (!code || !isValidWorkspaceCode(code)) {
    return (
      <main style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center" }}>
        <p style={{ color: "#7a6a5c" }}>ワークスペースを読み込み中です…</p>
      </main>
    );
  }

  return (
    <div className="workspace-shell" data-mobile-view={selectedId ? "note" : "list"} style={{ display: "flex", minHeight: "100vh" }}>
      <aside
        className="workspace-sidebar"
        style={{
          width: 300,
          flexShrink: 0,
          borderRight: "1px solid rgba(44,24,16,0.1)",
          background: "#fff",
        }}
      >
        <div style={{ padding: "18px 18px 12px", borderBottom: "1px solid rgba(44,24,16,0.08)" }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 4 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
              <GiraffeLogo size={24} color="var(--dark-brown)" />
              <strong
                style={{
                  fontFamily: "var(--font-heading)",
                  fontSize: 18,
                  color: "var(--dark-brown)",
                  whiteSpace: "nowrap",
                }}
              >
                Never Note
              </strong>
            </div>
            <button
              onClick={handleLeave}
              className="tap-target"
              title="ワークスペースを退出"
              style={{
                flexShrink: 0,
                border: "1px solid rgba(44,24,16,0.15)",
                background: "transparent",
                borderRadius: 6,
                padding: "4px 10px",
                fontSize: 12,
                color: "#8a5a3c",
              }}
            >
              退出
            </button>
          </div>
          <p
            style={{
              margin: "0 0 12px",
              fontSize: 12,
              color: "#a89685",
              fontFamily: "var(--font-body)",
              letterSpacing: "0.02em",
            }}
          >
            ワークスペース: <span style={{ fontWeight: 600, color: "#7a6a5c" }}>{code}</span>
          </p>
          <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: "#7a6a5c", marginBottom: 12 }}>
            <span
              style={{
                width: 7,
                height: 7,
                borderRadius: "50%",
                background: "#3f9142",
                display: "inline-block",
              }}
            />
            {onlineCount}人がオンライン
          </div>
          <input
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder="ノートを検索"
            style={{
              width: "100%",
              padding: "10px 10px",
              borderRadius: 8,
              border: "1px solid rgba(44,24,16,0.15)",
              fontSize: 16,
              fontFamily: "var(--font-body)",
            }}
          />
        </div>

        {showTrash ? (
          <>
            <button
              onClick={() => setShowTrash(false)}
              className="tap-target"
              style={{
                margin: 14,
                padding: "10px 0",
                borderRadius: 8,
                border: "1px solid rgba(44,24,16,0.15)",
                background: "transparent",
                color: "var(--dark-brown)",
                fontWeight: 600,
                fontSize: 14,
              }}
            >
              ← ノート一覧に戻る
            </button>
            <div style={{ flex: 1, overflowY: "auto", padding: "0 8px 8px" }}>
              <p style={{ padding: "0 10px", fontSize: 12, color: "#a89685" }}>
                {trashedNotes.length === 0
                  ? "ゴミ箱は空です"
                  : "元に戻すか、完全に削除できます（完全削除は元に戻せません）"}
              </p>
              {trashedNotes.map((note) => (
                <div
                  key={note.id}
                  style={{
                    padding: "10px",
                    borderRadius: 8,
                    marginBottom: 4,
                    border: "1px solid rgba(44,24,16,0.1)",
                  }}
                >
                  <p
                    style={{
                      margin: "0 0 8px",
                      fontSize: 14,
                      fontWeight: 600,
                      color: "var(--dark-brown)",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {note.title || "無題のノート"}
                  </p>
                  <div style={{ display: "flex", gap: 6 }}>
                    <button
                      onClick={() => handleRestoreNote(note.id)}
                      className="tap-target"
                      style={{
                        flex: 1,
                        border: "1px solid rgba(44,24,16,0.15)",
                        background: "var(--cream)",
                        borderRadius: 6,
                        padding: "6px 0",
                        fontSize: 12,
                        color: "var(--dark-brown)",
                        fontWeight: 600,
                      }}
                    >
                      元に戻す
                    </button>
                    <button
                      onClick={() => handlePermanentDelete(note.id)}
                      className="tap-target"
                      style={{
                        flex: 1,
                        border: "1px solid rgba(44,24,16,0.15)",
                        background: "transparent",
                        borderRadius: 6,
                        padding: "6px 0",
                        fontSize: 12,
                        color: "#b3401f",
                        fontWeight: 600,
                      }}
                    >
                      完全に削除
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </>
        ) : (
          <>
            <button
              onClick={handleNewNote}
              className="tap-target"
              style={{
                margin: 14,
                padding: "12px 0",
                borderRadius: 8,
                border: "none",
                background: "var(--amber)",
                color: "var(--dark-brown)",
                fontWeight: 700,
                fontSize: 14,
              }}
            >
              + 新しいノート
            </button>

            <div style={{ flex: 1, overflowY: "auto", padding: "0 8px 8px" }}>
              {loading && <p style={{ padding: "0 10px", fontSize: 12, color: "#a89685" }}>読み込み中…</p>}
              {!loading && filtered.length === 0 && (
                <p style={{ padding: "0 10px", fontSize: 12, color: "#a89685" }}>
                  {searchTerm ? "見つかりませんでした" : "まだノートがありません"}
                </p>
              )}
              {filtered.map((note) => (
                <button
                  key={note.id}
                  type="button"
                  onClick={() => setSelectedId(note.id)}
                  className="note-list-item tap-target"
                  style={{
                    display: "block",
                    width: "100%",
                    textAlign: "left",
                    padding: "12px 10px",
                    borderRadius: 8,
                    cursor: "pointer",
                    marginBottom: 2,
                    background: selectedId === note.id ? "var(--cream)" : "transparent",
                    border: selectedId === note.id ? "1px solid rgba(44,24,16,0.1)" : "1px solid transparent",
                    font: "inherit",
                    color: "inherit",
                    WebkitAppearance: "none",
                    appearance: "none",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                    <span
                      style={{
                        fontSize: 14,
                        fontWeight: 600,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {note.pinned && "📌 "}
                      {note.shareToken && "🌐 "}
                      {note.attachments?.length > 0 && "📎 "}
                      {note.title || "無題のノート"}
                    </span>
                    {getNoteBadge(note) === "new" && (
                      <span
                        style={{
                          flexShrink: 0,
                          fontSize: 9,
                          fontWeight: 700,
                          letterSpacing: "0.03em",
                          color: "var(--dark-brown)",
                          background: "var(--amber)",
                          padding: "2px 6px",
                          borderRadius: 4,
                        }}
                      >
                        NEW
                      </span>
                    )}
                    {getNoteBadge(note) === "updated" && (
                      <span
                        style={{
                          flexShrink: 0,
                          fontSize: 9,
                          fontWeight: 700,
                          letterSpacing: "0.03em",
                          color: "var(--dark-brown)",
                          background: "var(--amber)",
                          padding: "2px 6px",
                          borderRadius: 4,
                        }}
                      >
                        更新
                      </span>
                    )}
                  </div>
                  <p
                    style={{
                      margin: "3px 0 0",
                      fontSize: 12,
                      color: "#a89685",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {(note.content || "内容なし").slice(0, 60)}
                  </p>
                </button>
              ))}
            </div>
          </>
        )}

        <button
          onClick={() => setShowTrash(true)}
          className="tap-target"
          style={{
            margin: "0 14px 8px",
            padding: "8px 0",
            borderRadius: 8,
            border: "none",
            background: "transparent",
            color: "#a89685",
            fontSize: 12,
          }}
        >
          🗑 ゴミ箱{trashedNotes.length > 0 ? `（${trashedNotes.length}）` : ""}
        </button>

        <button
          onClick={handleLeave}
          className="tap-target"
          style={{
            margin: "0 14px 14px",
            padding: "10px 0",
            borderRadius: 8,
            border: "1px solid rgba(44,24,16,0.15)",
            background: "transparent",
            color: "#8a5a3c",
            fontSize: 13,
          }}
        >
          ワークスペースを退出
        </button>
      </aside>

      <main className="workspace-main" style={{ flex: 1, background: "var(--cream)" }}>
        {selectedNote ? (
          <>
            <div
              style={{
                padding: "14px 20px",
                borderBottom: "1px solid rgba(44,24,16,0.08)",
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 10,
                flexWrap: "wrap",
              }}
            >
              <button
                onClick={() => setSelectedId(null)}
                className="mobile-back-button tap-target"
                aria-label="ノート一覧に戻る"
                style={{
                  border: "1px solid rgba(44,24,16,0.15)",
                  background: "transparent",
                  borderRadius: 8,
                  padding: "8px 12px",
                  fontSize: 14,
                  color: "var(--dark-brown)",
                  flexShrink: 0,
                }}
              >
                ← 一覧
              </button>
              <input
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="無題のノート"
                style={{
                  flex: 1,
                  minWidth: 120,
                  border: "none",
                  background: "transparent",
                  fontFamily: "var(--font-heading)",
                  fontSize: 22,
                  fontWeight: 700,
                  color: "var(--dark-brown)",
                  outline: "none",
                }}
              />
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
                <span style={{ fontSize: 12, color: "#a89685", minWidth: 50, textAlign: "right" }}>
                  {uploadingCount > 0 ? "アップロード中…" : saveState === "saving" ? "保存中…" : "保存済み"}
                </span>
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  onChange={(e) => {
                    handleFilesSelected(e.target.files);
                    e.target.value = "";
                  }}
                  style={{ display: "none" }}
                />
                <button
                  onClick={() => fileInputRef.current?.click()}
                  title="ファイルを添付"
                  className="tap-target"
                  disabled={uploadingCount > 0}
                  style={{
                    border: "1px solid rgba(44,24,16,0.15)",
                    background: "transparent",
                    borderRadius: 8,
                    padding: "8px 12px",
                    fontSize: 14,
                  }}
                >
                  📎
                </button>
                <button
                  onClick={() => handleCopyLink(selectedNote)}
                  title="このノートへのリンクをコピー（他のノートに貼ると相互リンクされます）"
                  className="tap-target"
                  style={{
                    border: "1px solid rgba(44,24,16,0.15)",
                    background: linkCopied ? "var(--yellow)" : "transparent",
                    borderRadius: 8,
                    padding: "8px 12px",
                    fontSize: 14,
                    whiteSpace: "nowrap",
                  }}
                >
                  {linkCopied ? "コピーしました" : "🔗"}
                </button>
                <button
                  onClick={() => setShareOpen((v) => !v)}
                  title={selectedNote.shareToken ? "共有中（クリックで共有の設定を開く）" : "このノートだけを共有するリンクを作る"}
                  aria-expanded={shareOpen}
                  className="tap-target"
                  style={{
                    border: "1px solid rgba(44,24,16,0.15)",
                    background: selectedNote.shareToken ? "var(--yellow)" : shareOpen ? "var(--cream)" : "transparent",
                    borderRadius: 8,
                    padding: "8px 12px",
                    fontSize: 14,
                    whiteSpace: "nowrap",
                  }}
                >
                  {selectedNote.shareToken ? "🌐 共有中" : "📤"}
                </button>
                <button
                  onClick={() => togglePin(selectedNote)}
                  title="ピン留め"
                  className="tap-target"
                  style={{
                    border: "1px solid rgba(44,24,16,0.15)",
                    background: selectedNote.pinned ? "var(--yellow)" : "transparent",
                    borderRadius: 8,
                    padding: "8px 12px",
                    fontSize: 14,
                  }}
                >
                  📌
                </button>
                <button
                  onClick={() => handleDelete(selectedNote.id)}
                  title="ゴミ箱に移動"
                  className="tap-target"
                  style={{
                    border: "1px solid rgba(44,24,16,0.15)",
                    background: "transparent",
                    borderRadius: 8,
                    padding: "8px 12px",
                    fontSize: 14,
                    color: "#b3401f",
                  }}
                >
                  削除
                </button>
              </div>
            </div>
            {shareOpen && (
              <div
                style={{
                  padding: "14px 20px",
                  borderBottom: "1px solid rgba(44,24,16,0.08)",
                  background: "#fff",
                }}
              >
                {!selectedNote.shareToken ? (
                  <>
                    <p style={{ margin: "0 0 6px", fontSize: 14, fontWeight: 700 }}>このノートだけを共有</p>
                    <p style={{ margin: "0 0 12px", fontSize: 12, color: "#7a6a5c", lineHeight: 1.7 }}>
                      リンクを知っている人は、このノートのタイトル・本文・添付ファイルを読み取り専用で見られます。
                      ワークスペースの他のノートや招待コードは見えません。本文中のノートリンクは共有版には含まれません。
                    </p>
                    <button
                      onClick={handleStartShare}
                      disabled={shareBusy}
                      className="tap-target"
                      style={{
                        border: "none",
                        background: "var(--amber)",
                        color: "var(--dark-brown)",
                        fontWeight: 700,
                        fontSize: 14,
                        borderRadius: 8,
                        padding: "10px 16px",
                      }}
                    >
                      {shareBusy ? "作成中…" : "共有リンクを作成"}
                    </button>
                  </>
                ) : (
                  <>
                    <p style={{ margin: "0 0 8px", fontSize: 14, fontWeight: 700 }}>🌐 このノートを共有中</p>
                    <div style={{ display: "flex", gap: 8, marginBottom: 8 }}>
                      <input
                        readOnly
                        value={makeShareUrl(typeof window !== "undefined" ? window.location.origin : "", selectedNote.shareToken)}
                        onFocus={(e) => e.target.select()}
                        style={{
                          flex: 1,
                          minWidth: 0,
                          padding: "9px 10px",
                          borderRadius: 8,
                          border: "1px solid rgba(44,24,16,0.15)",
                          fontSize: 16,
                          fontFamily: "var(--font-body)",
                        }}
                      />
                      <button
                        onClick={() => handleCopyShareUrl(selectedNote)}
                        className="tap-target"
                        style={{
                          flexShrink: 0,
                          border: "1px solid rgba(44,24,16,0.15)",
                          background: shareUrlCopied ? "var(--yellow)" : "var(--cream)",
                          borderRadius: 8,
                          padding: "8px 14px",
                          fontSize: 14,
                          fontWeight: 600,
                        }}
                      >
                        {shareUrlCopied ? "コピーしました" : "コピー"}
                      </button>
                    </div>
                    <p style={{ margin: "0 0 10px", fontSize: 12, color: "#7a6a5c", lineHeight: 1.7 }}>
                      リンクを知っている人は誰でも読み取り専用で見られます。編集内容は自動で共有版に反映されます。
                    </p>
                    {(selectedNote.attachments || []).some(
                      (a) => !(selectedNote.sharedFiles || []).some((f) => f.src === a.path)
                    ) && (
                      <p style={{ margin: "0 0 10px", fontSize: 12, color: "#8a5a1c", lineHeight: 1.7 }}>
                        共有に含まれていない添付ファイルがあります。{" "}
                        <button
                          onClick={handleRetryShareFiles}
                          disabled={shareBusy}
                          style={{
                            border: "1px solid rgba(44,24,16,0.15)",
                            background: "var(--cream)",
                            borderRadius: 6,
                            padding: "3px 10px",
                            fontSize: 12,
                          }}
                        >
                          {shareBusy ? "コピー中…" : "もう一度コピー"}
                        </button>
                      </p>
                    )}
                    <button
                      onClick={handleStopShare}
                      disabled={shareBusy}
                      className="tap-target"
                      style={{
                        border: "1px solid rgba(44,24,16,0.15)",
                        background: "transparent",
                        color: "#b3401f",
                        fontWeight: 600,
                        fontSize: 13,
                        borderRadius: 8,
                        padding: "8px 14px",
                      }}
                    >
                      共有を停止
                    </button>
                  </>
                )}
                {shareError && (
                  <p role="alert" style={{ margin: "10px 0 0", fontSize: 12, color: "#b3401f" }}>
                    {shareError}
                  </p>
                )}
                {shareNotice && (
                  <p style={{ margin: "10px 0 0", fontSize: 12, color: "#8a5a1c", lineHeight: 1.7 }}>{shareNotice}</p>
                )}
              </div>
            )}
            {selectedNote.attachments?.some((a) => a.contentType?.startsWith("image/")) && (
              <div
                style={{
                  padding: "14px 20px",
                  borderBottom: "1px solid rgba(44,24,16,0.08)",
                  display: "flex",
                  flexWrap: "wrap",
                  gap: 10,
                }}
              >
                {selectedNote.attachments
                  .filter((a) => a.contentType?.startsWith("image/"))
                  .map((a) => (
                    <div key={a.path} style={{ position: "relative", flexShrink: 0 }}>
                      <a href={a.url} target="_blank" rel="noopener noreferrer" style={{ display: "flex" }}>
                        <img
                          src={a.url}
                          alt={a.name}
                          style={{
                            width: 130,
                            height: 130,
                            objectFit: "cover",
                            borderRadius: 10,
                            border: "1px solid rgba(44,24,16,0.12)",
                            display: "block",
                          }}
                        />
                      </a>
                      <button
                        onClick={() => handleRemoveAttachment(a)}
                        aria-label={`${a.name}を削除`}
                        style={{
                          position: "absolute",
                          top: 4,
                          right: 4,
                          width: 22,
                          height: 22,
                          borderRadius: "50%",
                          border: "none",
                          background: "rgba(44,24,16,0.65)",
                          color: "#fff",
                          fontSize: 13,
                          lineHeight: 1,
                          cursor: "pointer",
                        }}
                      >
                        ×
                      </button>
                    </div>
                  ))}
              </div>
            )}
            {(selectedNote.attachments?.some((a) => !a.contentType?.startsWith("image/")) || attachmentError) && (
              <div
                style={{
                  padding: "12px 20px",
                  borderBottom: "1px solid rgba(44,24,16,0.08)",
                  display: "flex",
                  flexWrap: "wrap",
                  gap: 8,
                }}
              >
                {attachmentError && (
                  <p role="alert" style={{ width: "100%", margin: 0, fontSize: 12, color: "#b3401f" }}>
                    {attachmentError}
                  </p>
                )}
                {selectedNote.attachments
                  ?.filter((a) => !a.contentType?.startsWith("image/"))
                  .map((a) => (
                    <div
                      key={a.path}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 6,
                        padding: "6px 8px",
                        borderRadius: 8,
                        background: "var(--cream)",
                        border: "1px solid rgba(44,24,16,0.1)",
                        fontSize: 12,
                        maxWidth: "100%",
                      }}
                    >
                      <span>📄</span>
                      <a
                        href={a.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        style={{
                          color: "var(--dark-brown)",
                          textDecoration: "none",
                          fontWeight: 600,
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                          maxWidth: 180,
                        }}
                      >
                        {a.name}
                      </a>
                      <span style={{ color: "#a89685" }}>{formatFileSize(a.size)}</span>
                      <button
                        onClick={() => handleRemoveAttachment(a)}
                        aria-label={`${a.name}を削除`}
                        style={{
                          border: "none",
                          background: "transparent",
                          color: "#a89685",
                          cursor: "pointer",
                          fontSize: 14,
                          lineHeight: 1,
                          padding: "0 2px",
                        }}
                      >
                        ×
                      </button>
                    </div>
                  ))}
              </div>
            )}
            {(sameWorkspaceOutgoing.length > 0 || crossWorkspaceOutgoing.length > 0 || backlinks.length > 0) && (
              <div
                style={{
                  padding: "12px 20px",
                  borderBottom: "1px solid rgba(44,24,16,0.08)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 8,
                }}
              >
                {(sameWorkspaceOutgoing.length > 0 || crossWorkspaceOutgoing.length > 0) && (
                  <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                    <span style={{ fontSize: 11, color: "#a89685", marginRight: 2 }}>🔗 リンク先:</span>
                    {sameWorkspaceOutgoing.map((n) => (
                      <button
                        key={n.id}
                        onClick={() => setSelectedId(n.id)}
                        className="tap-target"
                        style={linkChipStyle}
                      >
                        {n.title || "無題のノート"}
                      </button>
                    ))}
                    {crossWorkspaceOutgoing.map((t) => {
                      const key = `${t.code}:${t.noteId}`;
                      const titleState = crossWorkspaceTitles[key];
                      if (titleState === null) return null; // not found — skip silently
                      const label = titleState && titleState !== "loading" ? titleState : "読み込み中…";
                      return (
                        <button
                          key={key}
                          onClick={() => router.push(`/workspace/${t.code}/?open=${t.noteId}`)}
                          className="tap-target"
                          title={`別のワークスペース（${t.code}）のノートへ移動`}
                          style={linkChipStyle}
                        >
                          {label}
                          <span style={{ color: "#a89685", fontWeight: 400 }}> ↗ {t.code}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
                {backlinks.length > 0 && (
                  <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                    <span style={{ fontSize: 11, color: "#a89685", marginRight: 2 }}>🔗 リンク元:</span>
                    {backlinks.map((n) => (
                      <button
                        key={n.id}
                        onClick={() => setSelectedId(n.id)}
                        className="tap-target"
                        style={linkChipStyle}
                      >
                        {n.title || "無題のノート"}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
            <textarea
              value={content}
              onChange={(e) => setContent(e.target.value)}
              onPaste={handleTextareaPaste}
              placeholder="入力を始めてください…（画像をペーストすると添付されます）"
              style={{
                flex: 1,
                border: "none",
                outline: "none",
                resize: "none",
                background: "transparent",
                padding: "20px",
                fontSize: 16,
                lineHeight: 1.8,
                fontFamily: "var(--font-body)",
                color: "var(--dark-brown)",
              }}
            />
          </>
        ) : (
          <EmptyState hasNotes={notes.some((n) => !n.trashed)} onCreate={handleNewNote} />
        )}
      </main>
    </div>
  );
}

function EmptyState({ hasNotes, onCreate }) {
  return (
    <div
      style={{
        flex: 1,
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        position: "relative",
        gap: 12,
      }}
    >
      <div className="spot-field" aria-hidden="true">
        <span className="spot" style={{ width: 140, height: 120, top: "20%", left: "20%" }} />
        <span className="spot" style={{ width: 100, height: 90, top: "60%", left: "70%" }} />
      </div>
      <GiraffeLogo size={40} color="var(--amber)" />
      <p style={{ color: "#a89685", fontSize: 14, position: "relative" }}>
        {hasNotes ? "左のリストからノートを選んでください" : "最初のノートを作成しましょう"}
      </p>
      {!hasNotes && (
        <button
          onClick={onCreate}
          style={{
            position: "relative",
            padding: "10px 20px",
            borderRadius: 8,
            border: "none",
            background: "var(--amber)",
            color: "var(--dark-brown)",
            fontWeight: 700,
            fontSize: 13,
          }}
        >
          + 新しいノート
        </button>
      )}
    </div>
  );
}
