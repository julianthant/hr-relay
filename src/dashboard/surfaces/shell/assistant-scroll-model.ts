import { useCallback, useRef, useState } from 'react';

export function useTranscript() {
  const transcript = useRef<HTMLDivElement>(null);
  const atLatest = useRef(true);
  const [showLatest, setShowLatest] = useState(false);
  const attachTranscript = useCallback((element: HTMLDivElement | null) => {
    transcript.current = element;
    if (element === null) return undefined;
    const observer = new ResizeObserver(() => {
      if (atLatest.current) element.scrollTop = element.scrollHeight;
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  function latest() {
    atLatest.current = true;
    const element = transcript.current;
    if (element) element.scrollTop = element.scrollHeight;
    setShowLatest(false);
  }
  function onScroll() {
    const element = transcript.current;
    if (!element) return;
    atLatest.current = element.scrollHeight - element.clientHeight - element.scrollTop < 48;
    setShowLatest(!atLatest.current);
  }
  return { transcript, attachTranscript, atLatest, showLatest, latest, onScroll };
}
