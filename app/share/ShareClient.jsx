"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { doc, onSnapshot } from "firebase/firestore";
import { db } from "@/lib/firebase";
import { isValidShareToken } from "@/lib/shares";
import { formatFileSize } from "@/lib/attachments";
import GiraffeLogo from "@/components/GiraffeLogo";

const URL_PATTERN = /(https?:\/\/[^\s<>"']+)/g;

// Plain text with clickable http(s) links. Built from React elements
// (never innerHTML), so shared content can't inject markup.
function LinkifiedText({ text }) {
  const parts = text.split(URL_PATTERN);
  return parts.map((part, i) =>
    i % 2 === 1 ? (
      <a key={i} href={part} target="_blank" rel="noopener noreferrer nofollow" style={{ color: "#8a5a1c" }}>
        {part}
      </a>
    ) : (
      <span key={i}>{part}</span>
    )
  );
}

function formatUpdatedAt(ts) {
  try {
    const d = ts?.toDate?.();
    if (!d) return "";
    return d.toLocaleString("ja-JP", { year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
  } catch (err) {
    return "";
  }
}

export default function ShareClient() {
  const searchParams = useSearchParams();
  const token = searchParams.get("t");
  const [state, setState] = useState("loading"); // loading | ready | missing | error
  const [note, setNote] = useState(null);

  useEffect(() => {
    if (!isValidShareToken(token)) {
      setState("missing");
      return;
    }
    // Live: edits show up without reloading, and if the owner stops
    // sharing the page switches to the "ended" message by itself.
    const unsubscribe = onSnapshot(
      doc(db, "shares", token),
      (snap) => {
        if (!snap.exists()) {
          setNote(null);
          setState("missing");
          return;
        }
        setNote(snap.data());
        setState("ready");
      },
      () => setState("error")
    );
    return () => unsubscribe();
  }, [token]);

  const images = (note?.attachments || []).filter((a) => a.contentType?.startsWith("image/"));
  const files = (note?.attachments || []).filter((a) => !a.contentType?.startsWith("image/"));

  return (
    <div style={{ minHeight: "100vh", background: "var(--cream)" }}>
      <header
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          padding: "14px 20px",
          borderBottom: "1px solid rgba(44,24,16,0.08)",
          background: "#fff",
        }}
      >
        <Link href="/" style={{ display: "flex", alignItems: "center", gap: 8, textDecoration: "none" }}>
          <GiraffeLogo size={24} color="var(--dark-brown)" />
          <strong style={{ fontFamily: "var(--font-heading)", fontSize: 18, color: "var(--dark-brown)" }}>Never Note</strong>
        </Link>
        <span style={{ fontSize: 12, color: "#a89685" }}>共有されたノート（閲覧のみ）</span>
      </header>

      <main style={{ maxWidth: 760, margin: "0 auto", padding: "24px 16px 56px" }}>
        {state === "loading" && <p style={{ color: "#7a6a5c" }}>読み込み中…</p>}

        {state === "missing" && (
          <div style={{ textAlign: "center", padding: "56px 12px" }}>
            <p style={{ fontSize: 17, fontWeight: 600, margin: "0 0 8px" }}>このノートは表示できません</p>
            <p style={{ fontSize: 14, color: "#7a6a5c", margin: 0, lineHeight: 1.7 }}>
              共有が終了したか、リンクが正しくない可能性があります。
              <br />
              共有した方にご確認ください。
            </p>
          </div>
        )}

        {state === "error" && (
          <p role="alert" style={{ color: "#b3401f", fontSize: 14 }}>
            読み込みに失敗しました。時間をおいて再読み込みしてください。
          </p>
        )}

        {state === "ready" && note && (
          <article>
            <h1 style={{ fontSize: 28, margin: "0 0 6px", color: "var(--dark-brown)", wordBreak: "break-word" }}>
              {note.title || "無題のノート"}
            </h1>
            {formatUpdatedAt(note.updatedAt) && (
              <p style={{ margin: "0 0 20px", fontSize: 12, color: "#a89685" }}>
                最終更新: {formatUpdatedAt(note.updatedAt)}
              </p>
            )}

            {images.length > 0 && (
              <div style={{ display: "flex", flexWrap: "wrap", gap: 10, marginBottom: 18 }}>
                {images.map((a) => (
                  <a key={a.path} href={a.url} target="_blank" rel="noopener noreferrer" style={{ display: "flex" }}>
                    <img
                      src={a.url}
                      alt={a.name}
                      referrerPolicy="no-referrer"
                      style={{
                        maxWidth: "100%",
                        maxHeight: 360,
                        objectFit: "contain",
                        borderRadius: 10,
                        border: "1px solid rgba(44,24,16,0.12)",
                        background: "#fff",
                        display: "block",
                      }}
                    />
                  </a>
                ))}
              </div>
            )}

            <div
              style={{
                background: "#fff",
                border: "1px solid rgba(44,24,16,0.1)",
                borderRadius: 12,
                padding: "18px 18px",
                fontSize: 16,
                lineHeight: 1.8,
                whiteSpace: "pre-wrap",
                wordBreak: "break-word",
                boxShadow: "var(--shadow-soft)",
              }}
            >
              {note.content ? <LinkifiedText text={note.content} /> : <span style={{ color: "#a89685" }}>内容なし</span>}
            </div>

            {files.length > 0 && (
              <div style={{ marginTop: 18 }}>
                <p style={{ margin: "0 0 8px", fontSize: 13, fontWeight: 600, color: "#5a4a3c" }}>添付ファイル</p>
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  {files.map((a) => (
                    <a
                      key={a.path}
                      href={a.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        gap: 10,
                        padding: "10px 12px",
                        background: "#fff",
                        border: "1px solid rgba(44,24,16,0.12)",
                        borderRadius: 8,
                        textDecoration: "none",
                        fontSize: 14,
                      }}
                    >
                      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>📎 {a.name}</span>
                      <span style={{ flexShrink: 0, color: "#a89685", fontSize: 12 }}>{formatFileSize(a.size || 0)}</span>
                    </a>
                  ))}
                </div>
              </div>
            )}
          </article>
        )}
      </main>
    </div>
  );
}
