import React from "react";
import PropTypes from "prop-types";

// A brand-tinted hover/focus tooltip in pure Tailwind (no antd), for the scoped
// #landing surface (onboarding wizard etc.). Render it INSIDE an element that is
// `group relative`: it reveals on group-hover and group-focus-VISIBLE, and is
// positioned above that row. focus-visible (not focus-within) is deliberate: a
// mouse click focuses the row but is NOT focus-visible, so the tooltip is not
// left stuck open after a click — only keyboard focus (Tab) reveals it.
//
// - The body is the scrollable box: a long description is capped (max-h-48) and
//   scrolls inside it; overscroll-contain stops the scroll chaining to the page.
//   `block` is load-bearing — max-height + overflow are IGNORED on an inline
//   element, so an inline body would grow unbounded instead of scrolling.
// - The caret is a rotated square UNDER the body and a SIBLING of it (not a
//   child), so the body's `overflow` never clips it.
// - pointer-events-none while hidden so it never blocks the row; the body is
//   re-enabled on hover/focus so the wheel can scroll it.
//
// Renders nothing when there is no text.
const WRAP =
  "pointer-events-none absolute bottom-full left-4 z-20 mb-2 opacity-0" +
  " transition-opacity duration-150 group-hover:opacity-100" +
  " group-focus-visible:opacity-100";
const BODY =
  "pointer-events-none block w-fit max-h-48 overflow-y-auto" +
  " overscroll-contain whitespace-normal break-words rounded-lg" +
  " bg-brand-deep px-3 py-2 text-left text-sm font-normal text-white" +
  " shadow-lg group-hover:pointer-events-auto" +
  " group-focus-visible:pointer-events-auto";
const ARROW =
  "pointer-events-none absolute left-6 top-full h-2 w-2 -translate-y-1/2" +
  " rotate-45 bg-brand-deep";

const HoverTooltip = ({ text }) =>
  text ? (
    <span className={WRAP}>
      <span role="tooltip" className={BODY}>
        {text}
      </span>
      <span aria-hidden="true" className={ARROW} />
    </span>
  ) : null;

HoverTooltip.propTypes = {
  text: PropTypes.string,
};

HoverTooltip.defaultProps = {
  text: "",
};

export default HoverTooltip;
