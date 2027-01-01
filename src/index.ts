import {
    XmlParserElementNode,
    XmlParserNode,
    XmlParserProcessingInstructionNode,
    XmlParserTextNode
} from 'xml-parser-xo';
import {
    BitBuffer,
    BitReader,
    XmlParserContentNode,
    XmlStreamMutation,
    XmlStreamParser,
    XmlStreamVisitor
} from './streaming-parser';

export type XMLFormatterOptions = {

    /**
     * List of XML element paths to ignore during formatting.
     * This can be a partial path (element tag name) or full path starting from the document element.
     * e.g. ['/html/head/script', 'pre']
     */
    ignoredPaths?: string[];

    /**
     * The value used for indentation.
     * Default = '    '
     */
    indentation?: string;

    /**
     * Return false to exclude the node.
     */
    filter?: (node: XmlParserNode) => boolean;

    /**
     * True to keep content in the same line as the element.
     * Notes: Only works if element contains at least one text node.
     * Default: false
     */
    collapseContent?: boolean;

    /**
     * The line separator to use.
     * Default: '\r\n'
     */
    lineSeparator?: string;

    /**
     * To either end ad self closing tag with `<tag/>` or `<tag />`.
     * Default: false
     */
    whiteSpaceAtEndOfSelfclosingTag?: boolean;

    /**
     * Throw an error when XML fails to parse and get formatted.
     * Notes: If set to `false`, the original XML is returned when an error occurs.
     * Default: true
     */
    throwOnFailure?: boolean;

    /**
     * True to throw an error when parsing XML document with invalid content like mismatched closing tags.
     */
    strictMode?: boolean;

    /**
     * True to force empty tags to be self-closing.
     */
    forceSelfClosingEmptyTag?: boolean;

    /**
     * The quote characters that are used as attribute delimiter.
     * Valid options are 
     * - 'single' to use single quotes 
     * - 'double' to use double quotes
     * Default: 'double'
     */
    attributeQuotes?: 'double'|'single';
};

export type XMLFormatterMinifyOptions = Omit<XMLFormatterOptions, 'lineSeparator'|'indentation'>;

type XMLFormatterState = {
    builder: OutputBuilder;
    level: number;
    options: XMLFormatterOptions;
    path: string[];
};

/**
 * Accumulates output in bounded chunks and applies the final line separator
 * normalization while writing instead of copying the entire output string at
 * the end.
 */
class OutputBuilder {
    private parts: string[] = [];
    private chunks: string[] = [];
    private pendingCR = false;
    private readonly normalize: boolean;
    private readonly lineSeparator: string;
    // Track the raw (pre-normalization) tail so indent logic matches the
    // original formatter's newline regex checks before separator replacement.
    private rawEndsWithNewline = false;
    private rawTrailingSpaces = 0;
    public length = 0;

    constructor(lineSeparator: string | undefined) {
        this.normalize = !!lineSeparator;
        this.lineSeparator = lineSeparator as string;
    }

    append(piece: string): void {
        if (!piece) {
            return;
        }
        this.updateRawTail(piece);
        if (!this.normalize) {
            this.parts.push(piece);
            this.length += piece.length;
            this.flushIfNeeded();
            return;
        }

        let content = piece;
        let previousPendingLength = 0;
        if (this.pendingCR) {
            content = '\r' + content;
            this.pendingCR = false;
            previousPendingLength = 1;
        }
        if (content.endsWith('\r')) {
            content = content.slice(0, -1);
            this.pendingCR = true;
        }
        if (content.includes('\r\n')) {
            content = content.replace(/\r\n/g, '\n');
        }
        if (content.includes('\n')) {
            content = content.replace(/\n/g, this.lineSeparator);
        }

        this.length -= previousPendingLength;
        if (content.length > 0) {
            this.parts.push(content);
            this.length += content.length;
        }
        if (this.pendingCR) {
            this.length += 1;
        }
        this.flushIfNeeded();
    }

    finish(): string {
        if (this.pendingCR) {
            this.parts.push('\r');
            this.pendingCR = false;
        }
        this.flush();
        return this.chunks.join('');
    }

    endsWithNewlineSpaces(): boolean {
        return this.rawEndsWithNewline;
    }

    trimTrailingSpaces(): void {
        let remaining = this.rawTrailingSpaces;
        if (remaining === 0) {
            return;
        }
        this.rawTrailingSpaces = 0;

        let removed = 0;
        while (remaining > 0 && this.parts.length > 0) {
            const last = this.parts[this.parts.length - 1];
            let take = 0;
            while (take < last.length && take < remaining && last[last.length - 1 - take] === ' ') {
                take++;
            }
            if (take === 0) {
                break;
            }
            removed += take;
            remaining -= take;
            if (take === last.length) {
                this.parts.pop();
            } else {
                this.parts[this.parts.length - 1] = last.slice(0, last.length - take);
            }
        }
        while (remaining > 0 && this.chunks.length > 0) {
            const last = this.chunks[this.chunks.length - 1];
            let take = 0;
            while (take < last.length && take < remaining && last[last.length - 1 - take] === ' ') {
                take++;
            }
            if (take === 0) {
                break;
            }
            removed += take;
            remaining -= take;
            this.chunks.pop();
            if (take < last.length) {
                this.chunks.push(last.slice(0, last.length - take));
            }
        }
        this.length -= removed;
    }

    private updateRawTail(piece: string): void {
        let i = piece.length - 1;
        while (i >= 0 && piece[i] === ' ') {
            i--;
        }
        if (i < 0) {
            this.rawTrailingSpaces += piece.length;
            return;
        }
        this.rawEndsWithNewline = piece[i] === '\n';
        this.rawTrailingSpaces = piece.length - 1 - i;
    }

    private flushIfNeeded(): void {
        if (this.parts.length >= 4096) {
            this.flush();
        }
    }

    private flush(): void {
        if (this.parts.length > 0) {
            this.chunks.push(this.parts.join(''));
            this.parts = [];
        }
    }
}

function newLine(state: XMLFormatterState): void {
    if (!state.options.indentation && !state.options.lineSeparator) return;
    state.builder.append(String(state.options.lineSeparator));
    let i;
    for (i = 0; i < state.level; i++) {
        state.builder.append(String(state.options.indentation));
    }
}

function indent(state: XMLFormatterState): void {
    // Only re-indent the closing tag when it starts on its own line; otherwise
    // the whitespace belongs to the preserved content and must be left alone.
    if (!state.builder.endsWithNewlineSpaces()) return;
    state.builder.trimTrailingSpaces();
    let i;
    for (i = 0; i < state.level; i++) {
        state.builder.append(String(state.options.indentation));
    }
}

function appendContent(state: XMLFormatterState, content: string): void {
    state.builder.append(content);
}

function processContent(content: string, state: XMLFormatterState, preserveSpace: boolean): void {
    if (!preserveSpace) {
        const trimmedContent = content.trim();
        if (state.options.lineSeparator) {
            content = trimmedContent;
        } else if (trimmedContent.length === 0) {
            content = trimmedContent;
        }
    }
    if (content.length > 0) {
        if (!preserveSpace && state.builder.length > 0) {
            newLine(state);
        }
        appendContent(state, content);
    }
}

function isPathMatchingIgnoredPaths(path: string[], ignoredPaths: string[]): boolean {
    const fullPath = '/' + path.join('/');
    const pathLastPart = path[path.length - 1];
    return ignoredPaths.includes(pathLastPart) || ignoredPaths.includes(fullPath);
}

function processAttributes(state: XMLFormatterState, attributes: Record<string, string>): void {
    Object.keys(attributes).forEach(function(attr) {
        if(state.options.attributeQuotes === 'single') {
            const escaped = attributes[attr].replace(/'/g, '&apos;');
            appendContent(state, ' ' + attr + '=\'' + escaped + '\'');
        }
        else {
            const escaped = attributes[attr].replace(/"/g, '&quot;');
            appendContent(state, ' ' + attr + '="' + escaped + '"');
        }
    });
}

function processProcessingInstruction(node: XmlParserProcessingInstructionNode, state: XMLFormatterState, preserveSpace: boolean): void {
    if (!preserveSpace && state.builder.length > 0) {
        newLine(state);
    }
    appendContent(state, '<?' + node.name);
    appendContent(state, ' ' + node.content.trim());
    appendContent(state, '?>');
}

type MetadataFrame = {
    bitIndex: number;
    xmlPreserve: boolean;
    ignoredPath: boolean;
    collapseActive: boolean;
    childCount: number;
    firstChildWasText: boolean;
    hasNonWhitespaceText: boolean;
    hasCDATA: boolean;
    hasTextWithLineBreak: boolean;
    hasNonText: boolean;
};

/**
 * First pass used when `collapseContent` is enabled. It records which nodes
 * are excluded and which elements keep their content inline so the second
 * pass can format without building the complete element tree.
 */
class MetadataVisitor implements XmlStreamVisitor {
    private readonly frames: MetadataFrame[] = [];
    private readonly path: string[] = [];
    private readonly ownPreserve = new BitBuffer();
    private readonly options: XMLFormatterOptions;

    constructor(options: XMLFormatterOptions) {
        this.options = options;
    }

    getOwnPreserveReader(): BitReader {
        return this.ownPreserve.toReader();
    }

    onDeclaration(): void {
        // No element state is affected by a document declaration.
    }

    onElementStart(node: XmlParserElementNode, excluded: boolean, selfClosing: boolean): void {
        const bitIndex = this.ownPreserve.write(false);
        const xmlPreserve = node.attributes['xml:space'] === 'preserve';
        this.path.push(node.name);
        const ignoredPath = !xmlPreserve &&
            !!this.options.ignoredPaths &&
            isPathMatchingIgnoredPaths(this.path, this.options.ignoredPaths);
        const collapseActive = !xmlPreserve && !ignoredPath && this.options.collapseContent === true;

        const frame: MetadataFrame = {
            bitIndex,
            xmlPreserve,
            ignoredPath,
            collapseActive,
            childCount: 0,
            firstChildWasText: false,
            hasNonWhitespaceText: false,
            hasCDATA: false,
            hasTextWithLineBreak: false,
            hasNonText: false
        };

        const parent = this.frames[this.frames.length - 1];
        if (parent && !excluded) {
            parent.childCount++;
            if (parent.childCount === 1) {
                parent.firstChildWasText = false;
            }
            parent.hasNonText = true;
        }

        this.frames.push(frame);

        if (selfClosing) {
            this.finalizeFrame(frame, true);
            this.frames.pop();
            this.path.pop();
        }
    }

    onElementClose(): void {
        const frame = this.frames.pop();
        this.path.pop();
        if (frame) {
            this.finalizeFrame(frame, false);
        }
    }

    onContent(node: XmlParserContentNode, excluded: boolean): void {
        const frame = this.frames[this.frames.length - 1];
        if (!frame || excluded) {
            return;
        }
        frame.childCount++;
        if (frame.childCount === 1) {
            frame.firstChildWasText = node.type === 'Text';
        }
        if (node.type === 'Text') {
            const content = (node as XmlParserTextNode).content;
            if (content.trim().length > 0) {
                frame.hasNonWhitespaceText = true;
            }
            if (content.includes('\n')) {
                frame.hasTextWithLineBreak = true;
            }
        } else if (node.type === 'CDATA') {
            frame.hasCDATA = true;
        } else {
            frame.hasNonText = true;
        }
    }

    onProcessingInstruction(_node: XmlParserProcessingInstructionNode, excluded: boolean): void {
        const frame = this.frames[this.frames.length - 1];
        if (!frame || excluded) {
            return;
        }
        frame.childCount++;
        if (frame.childCount === 1) {
            frame.firstChildWasText = false;
        }
        frame.hasNonText = true;
    }

    private finalizeFrame(frame: MetadataFrame, selfClosing: boolean): void {
        let preserve: boolean;
        if (selfClosing) {
            preserve = frame.xmlPreserve || frame.ignoredPath;
        } else if (frame.xmlPreserve || frame.ignoredPath) {
            preserve = true;
        } else if (frame.collapseActive) {
            const containsTextNodes = frame.hasNonWhitespaceText ||
                frame.hasCDATA ||
                (frame.childCount === 1 && frame.firstChildWasText);
            preserve = containsTextNodes && (!frame.hasNonText || !frame.hasTextWithLineBreak);
        } else {
            preserve = false;
        }
        this.ownPreserve.set(frame.bitIndex, preserve);
    }
}

type FormatFrame = {
    effectivePreserve: boolean;
    ignoredPath: boolean;
    collapseActive: boolean;
    hadChildren: boolean;
    pendingBlankText?: string;
};

/**
 * Second pass (or single pass when collapseContent is disabled) that writes
 * formatted output directly as nodes are parsed.
 */
class StreamingFormatter implements XmlStreamVisitor {
    private readonly state: XMLFormatterState;
    private readonly frames: FormatFrame[] = [];
    private readonly collapseEnabled: boolean;
    private readonly ownPreserveReader?: BitReader;
    private suppressedDepth = 0;

    constructor(options: XMLFormatterOptions, ownPreserveReader?: BitReader) {
        this.state = {
            builder: new OutputBuilder(options.lineSeparator),
            level: 0,
            options,
            path: []
        };
        this.collapseEnabled = options.collapseContent === true;
        this.ownPreserveReader = ownPreserveReader;
    }

    getResult(): string {
        return this.state.builder.finish();
    }

    onDeclaration(node: XmlParserProcessingInstructionNode): void {
        processProcessingInstruction(node, this.state, false);
    }

    onElementStart(node: XmlParserElementNode, excluded: boolean, selfClosing: boolean): void {
        let ownPreserve = false;
        if (this.collapseEnabled && this.ownPreserveReader) {
            ownPreserve = this.ownPreserveReader.read();
        }

        if (this.suppressedDepth > 0 || excluded) {
            if (!selfClosing) {
                this.suppressedDepth++;
            }
            return;
        }

        const parent = this.frames[this.frames.length - 1];
        if (parent) {
            this.flushPendingBlankText(parent);
            if (!parent.hadChildren) {
                this.state.builder.append('>');
                parent.hadChildren = true;
            }
        }

        const parentPreserve = parent ? parent.effectivePreserve : false;
        this.state.path.push(node.name);

        if (!parentPreserve && this.state.builder.length > 0) {
            newLine(this.state);
        }

        appendContent(this.state, '<' + node.name);
        processAttributes(this.state, node.attributes);

        const xmlPreserve = node.attributes['xml:space'] === 'preserve';
        let effectivePreserve: boolean;
        let ignoredPath = false;
        if (this.collapseEnabled) {
            const initialPreserve = xmlPreserve || parentPreserve;
            if (!initialPreserve && this.state.options.ignoredPaths) {
                ignoredPath = isPathMatchingIgnoredPaths(this.state.path, this.state.options.ignoredPaths);
            }
            effectivePreserve = parentPreserve || ownPreserve;
        } else {
            let nodePreserveSpace = xmlPreserve || parentPreserve;
            if (!nodePreserveSpace && this.state.options.ignoredPaths) {
                ignoredPath = isPathMatchingIgnoredPaths(this.state.path, this.state.options.ignoredPaths);
                nodePreserveSpace = ignoredPath;
            }
            effectivePreserve = nodePreserveSpace;
        }

        if (selfClosing) {
            const selfClosingNodeClosingTag = this.state.options.whiteSpaceAtEndOfSelfclosingTag ? ' />' : '/>';
            appendContent(this.state, selfClosingNodeClosingTag);
            this.state.path.pop();
            return;
        }

        const collapseActive = this.collapseEnabled &&
            !parentPreserve &&
            !xmlPreserve &&
            !ignoredPath;
        this.state.level++;
        this.frames.push({
            effectivePreserve,
            ignoredPath,
            collapseActive,
            hadChildren: false
        });
    }

    onElementClose(node: XmlParserElementNode): void {
        if (this.suppressedDepth > 0) {
            this.suppressedDepth--;
            return;
        }

        const frame = this.frames.pop();
        if (!frame) {
            return;
        }
        // A pending blank text node at the end of an element is cleared by
        // the collapseContent preprocessing step.
        frame.pendingBlankText = undefined;
        this.state.level--;

        if (!frame.hadChildren) {
            if (this.state.options.forceSelfClosingEmptyTag) {
                const selfClosingNodeClosingTag = this.state.options.whiteSpaceAtEndOfSelfclosingTag ? ' />' : '/>';
                appendContent(this.state, selfClosingNodeClosingTag);
            } else {
                appendContent(this.state, '></' + node.name + '>');
            }
        } else {
            if (!frame.effectivePreserve) {
                newLine(this.state);
            }
            if (frame.ignoredPath) {
                indent(this.state);
            }
            appendContent(this.state, '</' + node.name + '>');
        }
        this.state.path.pop();
    }

    onContent(node: XmlParserContentNode, excluded: boolean): void {
        if (excluded || this.suppressedDepth > 0) {
            return;
        }
        const parent = this.frames[this.frames.length - 1];
        const isFirstChild = !parent || !parent.hadChildren;
        if (parent) {
            this.flushPendingBlankText(parent);
        }
        this.markParentHasChild();
        let content = node.content;
        if (parent && parent.collapseActive && node.type === 'Text') {
            if (content.includes('\n')) {
                content = content.trim();
            } else if (isFirstChild) {
                if (content.trim().length === 0) {
                    content = '';
                }
            } else if (content.trim().length === 0) {
                // Only the last text child of an element is cleared; defer the
                // decision until we know whether another child follows.
                parent.pendingBlankText = content;
                return;
            }
        }
        processContent(content, this.state, parent ? parent.effectivePreserve : false);
    }

    onProcessingInstruction(node: XmlParserProcessingInstructionNode, excluded: boolean): void {
        if (excluded || this.suppressedDepth > 0) {
            return;
        }
        const parent = this.frames[this.frames.length - 1];
        if (parent) {
            this.flushPendingBlankText(parent);
        }
        this.markParentHasChild();
        processProcessingInstruction(node, this.state, parent ? parent.effectivePreserve : false);
    }

    private markParentHasChild(): FormatFrame | undefined {
        const parent = this.frames[this.frames.length - 1];
        if (parent && !parent.hadChildren) {
            this.state.builder.append('>');
            parent.hadChildren = true;
        }
        return parent;
    }

    private flushPendingBlankText(frame: FormatFrame): void {
        if (frame.pendingBlankText !== undefined) {
            const content = frame.pendingBlankText;
            frame.pendingBlankText = undefined;
            processContent(content, this.state, frame.effectivePreserve);
        }
    }
}

/**
 * Converts the given XML into human readable format.
 */
function formatXml(xml: string, options: XMLFormatterOptions = {}): string {
    options.indentation = 'indentation' in options ? options.indentation : '    ';
    options.collapseContent = options.collapseContent === true;
    options.lineSeparator = 'lineSeparator' in options ? options.lineSeparator : '\r\n';
    options.whiteSpaceAtEndOfSelfclosingTag = options.whiteSpaceAtEndOfSelfclosingTag === true;
    options.throwOnFailure = options.throwOnFailure !== false;
    options.attributeQuotes = 'attributeQuotes' in options ? options.attributeQuotes : 'double';

    try {
        if (options.collapseContent) {
            const metadata = new MetadataVisitor(options);
            const recorder = new BitBuffer();
            const mutations: Map<number, XmlStreamMutation> | undefined =
                options.filter ? new Map<number, XmlStreamMutation>() : undefined;
            const recordingParser = new XmlStreamParser(xml, {
                filter: options.filter,
                strictMode: options.strictMode,
                excludedRecorder: recorder,
                mutationRecorder: mutations
            }, metadata);
            recordingParser.parse();

            const formatter = new StreamingFormatter(options, metadata.getOwnPreserveReader());
            const parser = new XmlStreamParser(xml, {
                strictMode: options.strictMode,
                excludedReader: recorder.toReader(),
                mutationReplay: mutations
            }, formatter);
            parser.parse();
            return formatter.getResult();
        }

        const formatter = new StreamingFormatter(options);
        const parser = new XmlStreamParser(xml, {
            filter: options.filter,
            strictMode: options.strictMode
        }, formatter);
        parser.parse();
        return formatter.getResult();
    } catch (err) {
        if (options.throwOnFailure) {
            throw err;
        }
        return xml;
    }
}

formatXml.minify = (xml: string, options: XMLFormatterMinifyOptions = {}) => {
    return formatXml(xml, {...options, indentation: '', lineSeparator: ''});
}

if (typeof module !== 'undefined' && typeof exports === 'object') {
    module.exports = formatXml;
}

export default formatXml;
