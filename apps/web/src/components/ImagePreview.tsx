import { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";

type Props = { thumb: string; blob: Blob; mime: string; name: string };

/** An image file's small preview in the inbox; a click shows the whole picture. */
export function ImagePreview({ thumb, blob, mime, name }: Props) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="item-thumb" onClick={() => setOpen(true)} aria-label={`View ${name}`} title="View image">
        <img src={thumb} alt="" draggable={false} />
      </button>
      {open && <ImageView blob={blob} mime={mime} name={name} onClose={() => setOpen(false)} />}
    </>
  );
}

function ImageView({ blob, mime, name, onClose }: Omit<Props, "thumb"> & { onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    const u = URL.createObjectURL(blob.slice(0, blob.size, mime));
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [blob, mime]);
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal(); // keeps focus inside, and gives it back to the preview when closed
    return () => dialog?.close();
  }, []);
  // A click anywhere but on the picture closes it; so does Escape (the dialog's own close event).
  return (
    <dialog ref={ref} className="image-view" aria-label={name} onClose={onClose} onClick={(e) => !(e.target instanceof HTMLImageElement) && ref.current?.close()}>
      <div className="image-view-bar">
        <span className="image-view-name">{name}</span>
        <button type="button" className="image-view-close" aria-label="Close" autoFocus>
          <X size={20} />
        </button>
      </div>
      <div className="image-view-stage">{url && <img src={url} alt={name} />}</div>
    </dialog>
  );
}
