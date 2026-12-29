import { useId, useState } from "react";
import { createPortal } from "react-dom";
import { Info } from "lucide-react";
import { t } from "./i18n";
import { usePopoverLayer } from "./use-popover-layer";

/** 首页卡片会裁剪溢出内容，展开的说明挂到页面浮层。 */
export function TakeoverHelp({ description, warning }: { description: string; warning: string }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const { rootRef, menuRef, menuStyle } = usePopoverLayer({ open, onOpenChange: setOpen, menuWidth: 320 });

  return (
    <div className="home-takeover-help" ref={rootRef}>
      <button
        aria-label={t("自动接管说明")}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        aria-describedby={open ? id : undefined}
        className="cx-icon-button"
        onClick={() => setOpen(value => !value)}
        title={open ? undefined : `${description}\n${warning}`}
        type="button"
      >
        <Info aria-hidden="true" />
      </button>
      {open && createPortal(
        <div className="home-takeover-info" id={id} ref={menuRef} role="note" style={menuStyle}>
          <div>{description}</div>
          <div>{warning}</div>
        </div>,
        document.body,
      )}
    </div>
  );
}
