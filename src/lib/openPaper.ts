import { createContext } from "react";

/** Opens a paper of the library at a page, from wherever an answer cites it. */
export const OpenPaper = createContext<(key: string, page?: number) => void>(() => {});
