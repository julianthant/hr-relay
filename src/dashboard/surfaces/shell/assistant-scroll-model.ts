import { useRef, useState } from 'react';

export function useTranscript() {
  const transcript = useRef<HTMLDivElement>(null);
  const [showLatest, setShowLatest] = useState(false);
  function latest() {
    const element = transcript.current;
    if (element) element.scrollTop = element.scrollHeight;
    setShowLatest(false);
  }
  function onScroll() {
    const element = transcript.current;
    if (element) setShowLatest(element.scrollHeight - element.clientHeight - element.scrollTop >= 48);
  }
  return { transcript, showLatest, latest, onScroll };
}
