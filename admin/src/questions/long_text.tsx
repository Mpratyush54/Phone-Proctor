import React from "react";
import type { RendererProps } from "./types";
import { TextQuestion } from "./short_text";

/** long_text: a long written answer with an optional word limit (marked by staff). */
export const LongTextQuestion = (props: RendererProps) => <TextQuestion {...props}/>;
