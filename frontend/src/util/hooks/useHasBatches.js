import { useEffect, useState } from "react";
import { api } from "../../lib";

/**
 * Whether the user has batches for this form, open or approved. In simple
 * approval mode nobody makes new ones, so the batch tabs are only offered to
 * people with a history to look at.
 */
const useHasBatches = (formId, enabled) => {
  const [hasBatches, setHasBatches] = useState(false);

  useEffect(() => {
    if (!enabled || !formId) {
      setHasBatches(false);
      return () => {};
    }
    let active = true;
    const urls = ["", "&approved=true"].map(
      (filter) => `batch/?form=${formId}&page=1${filter}`
    );
    Promise.all(urls.map((url) => api.get(url)))
      .then((responses) => {
        if (active) {
          setHasBatches(responses.some((res) => res.data.total > 0));
        }
      })
      .catch((e) => {
        console.error(e);
        if (active) {
          setHasBatches(false);
        }
      });
    return () => {
      active = false;
    };
  }, [formId, enabled]);

  return hasBatches;
};

export default useHasBatches;
