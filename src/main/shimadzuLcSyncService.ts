import { promises as fs } from "node:fs";
import path from "node:path";

const DEFAULT_SYNC_SETTING_XML_PATH =
  "C:\\ProgramData\\Shimadzu\\LabSolutionsSync\\Setting\\Setting.xml";
const SYNC_SETTING_XML_PATH_ENV_NAME = "LabSolSyncSettingPath";
const BATCH_OUTPUT_FILENAME = "test.txt";
const METHOD_OUTPUT_FILENAME = "method-template.lcm";
const LEGACY_METHOD_OUTPUT_FILENAME = "test.lcm";
const OPEN_TRIGGER_FILENAME = "Open.txt";
const ASCII_DATA_PATTERN = /^ASCIIData.*\.txt$/iu;
const DEFAULT_TIMEOUT_SECONDS = 600;
const RESULT_WAIT_BUFFER_MINUTES = 10;

export interface ShimadzuLcMeasurementRequest {
  batchTemplatePath: string | null;
  methodInputPath: string | null;
  outputDirectoryPath: string;
  params: Record<string, unknown>;
  pluginRootPath: string | null;
}

export interface ShimadzuLcMeasurementResult {
  asciiDataPath: string;
  chromatogramPointCount: number;
  logLines: string[];
  peakCount: number;
  reportPath: string;
}

interface SyncSettings {
  completedFolder: string;
  inputFolder: string;
}

interface MeasurementSettings {
  batchTemplatePath: string;
  equilibrationTimeMinutes: number;
  instrumentNo: number;
  methodTemplatePath: string;
  pollingIntervalSeconds: number;
  syncSettingXmlPath: string;
  timeoutSeconds: number;
  washConcentration: number;
  washTimeMinutes: number;
}

interface GradientPoint {
  conc: number;
  time: number;
}

interface AsciiChromatogramData {
  endTime: number;
  intensityUnits: string;
  signal: number[];
  startTime: number;
  time: number[];
  wavelength: string;
}

interface AsciiPeakData {
  area: number;
  endTime: number;
  height: number;
  peakId: number;
  resolution: number | null;
  retentionTime: number;
  startTime: number;
}

interface AsciiDataResult {
  chromatogram: AsciiChromatogramData;
  peaks: AsciiPeakData[];
}

export async function runShimadzuLcMeasurement(
  request: ShimadzuLcMeasurementRequest
): Promise<ShimadzuLcMeasurementResult> {
  const logLines: string[] = [];
  const settings = resolveMeasurementSettings(request);
  const syncSettings = await readSyncSettings(settings.syncSettingXmlPath, settings.instrumentNo);
  const gradient = readGradientPoints(request.params);
  const analysisTime = readPositiveNumber(request.params["analysis-time"]) ?? inferAnalysisTime(gradient);
  validateMeasurementProgram(gradient, analysisTime);
  const initialConc = gradient[0]?.conc ?? 5;
  const waitTimeoutSeconds = calculateWaitTimeoutSeconds({
    analysisTime,
    configuredTimeoutSeconds: settings.timeoutSeconds,
    equilibrationTimeMinutes: settings.equilibrationTimeMinutes,
    gradient,
    washTimeMinutes: settings.washTimeMinutes,
  });
  const lcTimeProgram = buildLcTimeProgram(
    gradient,
    analysisTime,
    settings.washConcentration,
    settings.washTimeMinutes
  );

  await fs.mkdir(request.outputDirectoryPath, { recursive: true });
  logLines.push(`Instrument: ${settings.instrumentNo}`);
  logLines.push(`Sync input: ${syncSettings.inputFolder}`);
  logLines.push(`Sync completed: ${syncSettings.completedFolder}`);
  logLines.push(`Analysis time: ${analysisTime.toFixed(2)} min`);
  logLines.push(`Gradient points: ${gradient.length}`);
  logLines.push(`Wait timeout: ${waitTimeoutSeconds} sec`);

  await prepareSyncInputFolder(syncSettings.inputFolder);
  const batchOutputPath = path.join(syncSettings.inputFolder, BATCH_OUTPUT_FILENAME);
  const methodOutputPath = path.join(syncSettings.inputFolder, METHOD_OUTPUT_FILENAME);
  const expectedBatchRuns = await createBatchFile({
    equilibrationTimeMinutes: settings.equilibrationTimeMinutes,
    initialConc,
    lcTimeProgram,
    outputPath: batchOutputPath,
    templatePath: settings.batchTemplatePath
  });
  await fs.copyFile(settings.methodTemplatePath, methodOutputPath);
  await writeInputSnapshots({
    batchSourcePath: batchOutputPath,
    methodSourcePath: methodOutputPath,
    outputDirectoryPath: request.outputDirectoryPath
  });
  logLines.push(`Batch file: ${batchOutputPath}`);
  logLines.push(`Method file: ${methodOutputPath}`);
  logLines.push(`Expected batch runs: ${expectedBatchRuns}`);

  const triggerStartedAt = Date.now();
  await fs.writeFile(path.join(syncSettings.inputFolder, OPEN_TRIGGER_FILENAME), "");
  logLines.push(`Trigger file: ${OPEN_TRIGGER_FILENAME}`);

  const asciiDataPath = await waitForAsciiData({
    completedFolder: syncSettings.completedFolder,
    expectedBatchRuns,
    pollingIntervalSeconds: settings.pollingIntervalSeconds,
    startedAtEpochMs: triggerStartedAt,
    timeoutSeconds: waitTimeoutSeconds
  });
  logLines.push(`ASCII data: ${asciiDataPath}`);

  const parsed = await parseAsciiDataFile(asciiDataPath);
  await writeMeasurementOutputs({
    asciiDataPath,
    outputDirectoryPath: request.outputDirectoryPath,
    parsed
  });
  const reportPath = path.join(request.outputDirectoryPath, "00_report.html");

  logLines.push(`Chromatogram points: ${parsed.chromatogram.time.length}`);
  logLines.push(`Peaks: ${parsed.peaks.length}`);
  logLines.push(`Report: ${reportPath}`);

  return {
    asciiDataPath,
    chromatogramPointCount: parsed.chromatogram.time.length,
    logLines,
    peakCount: parsed.peaks.length,
    reportPath
  };
}

function resolveMeasurementSettings(request: ShimadzuLcMeasurementRequest): MeasurementSettings {
  const params = request.params;
  const defaultTemplateRoot = request.pluginRootPath
    ? path.join(request.pluginRootPath, "SyncTemplates")
    : null;
  const batchTemplatePath =
    readNonEmptyString(params["batch-template-path"]) ??
    request.batchTemplatePath ??
    (defaultTemplateRoot ? path.join(defaultTemplateRoot, "batch-template.txt") : null);
  const methodTemplatePath =
    request.methodInputPath ??
    readNonEmptyString(params["method-template-path"]) ??
    (defaultTemplateRoot ? path.join(defaultTemplateRoot, "method-template.lcm") : null);

  if (!batchTemplatePath) {
    throw new Error("batch template path が未設定です。");
  }

  if (!methodTemplatePath) {
    throw new Error("method template path が未設定です。method input か template path を指定してください。");
  }

  return {
    batchTemplatePath,
    equilibrationTimeMinutes: readPositiveNumber(params["equilibration-time-minutes"]) ?? 0,
    instrumentNo: readInteger(params["instrument-no"]) ?? 1,
    methodTemplatePath,
    pollingIntervalSeconds: readInteger(params["polling-interval-seconds"]) ?? 5,
    syncSettingXmlPath:
      readNonEmptyString(params["sync-setting-xml-path"]) ?? resolveDefaultSyncSettingXmlPath(),
    timeoutSeconds: Math.max(readInteger(params["timeout-seconds"]) ?? DEFAULT_TIMEOUT_SECONDS, 0),
    washConcentration: clamp(readNumber(params["wash-concentration"]) ?? 95, 0, 100),
    washTimeMinutes: readPositiveNumber(params["wash-time-minutes"]) ?? 0
  };
}

function resolveDefaultSyncSettingXmlPath(): string {
  return process.env[SYNC_SETTING_XML_PATH_ENV_NAME]?.trim() || DEFAULT_SYNC_SETTING_XML_PATH;
}

async function readSyncSettings(
  syncSettingXmlPath: string,
  instrumentNo: number
): Promise<SyncSettings> {
  const xml = await readTextFileBestEffort(syncSettingXmlPath);
  const instrumentBlocks = xml.matchAll(
    /<(?:(?:[A-Za-z_][\w.-]*):)?Instrument\b[^>]*>([\s\S]*?)<\/(?:(?:[A-Za-z_][\w.-]*):)?Instrument>/gu
  );

  for (const match of instrumentBlocks) {
    const block = match[1] ?? "";
    const no = readInteger(readXmlElement(block, "No"));

    if (no !== instrumentNo) {
      continue;
    }

    const inputFolder = readXmlElement(block, "InputFolder");
    const completedFolder = readXmlElement(block, "CompletedFolder");

    if (!inputFolder || !completedFolder) {
      throw new Error(`Instrument ${instrumentNo} の InputFolder / CompletedFolder が空です。`);
    }

    return {
      completedFolder,
      inputFolder
    };
  }

  throw new Error(`Setting.xml に Instrument ${instrumentNo} が見つかりません。`);
}

function readXmlElement(xml: string, tagName: string): string | null {
  const tagPattern = `(?:(?:[A-Za-z_][\\w.-]*):)?${escapeRegExp(tagName)}`;
  const match = new RegExp(`<${tagPattern}\\b[^>]*>([\\s\\S]*?)<\\/${tagPattern}>`, "u").exec(xml);
  return match ? decodeXmlEntities(match[1]?.trim() ?? "") : null;
}

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&lt;/gu, "<")
    .replace(/&gt;/gu, ">")
    .replace(/&quot;/gu, '"')
    .replace(/&apos;/gu, "'")
    .replace(/&amp;/gu, "&");
}

async function prepareSyncInputFolder(inputFolder: string): Promise<void> {
  await fs.mkdir(inputFolder, { recursive: true });
  await Promise.all(
    [
      BATCH_OUTPUT_FILENAME,
      METHOD_OUTPUT_FILENAME,
      LEGACY_METHOD_OUTPUT_FILENAME,
      OPEN_TRIGGER_FILENAME,
    ].map((fileName) => fs.rm(path.join(inputFolder, fileName), { force: true }))
  );
}

function readGradientPoints(params: Record<string, unknown>): GradientPoint[] {
  const source = params["time-prog"];

  if (!Array.isArray(source)) {
    return [
      { conc: 5, time: 0 },
      { conc: 5, time: 2 },
      { conc: 95, time: 10 }
    ];
  }

  const points = source
    .map((item): GradientPoint | null => {
      if (!isRecord(item)) {
        return null;
      }

      const time = readNumber(item.time);
      const conc = readNumber(item.Conc) ?? readNumber(item.conc) ?? readNumber(item.phi);

      if (time === null || conc === null) {
        return null;
      }

      return {
        conc: clamp(conc, 0, 100),
        time: Math.max(time, 0)
      };
    })
    .filter((point): point is GradientPoint => point !== null)
    .sort((left, right) => left.time - right.time);

  return points.length > 0 ? points : readGradientPoints({});
}

function inferAnalysisTime(gradient: readonly GradientPoint[]): number {
  if (gradient.length === 0) {
    return 12;
  }

  return Math.max(...gradient.map((point) => point.time), 0) + 2;
}

function calculateWaitTimeoutSeconds({
  analysisTime,
  configuredTimeoutSeconds,
  equilibrationTimeMinutes,
  gradient,
  washTimeMinutes,
}: {
  analysisTime: number;
  configuredTimeoutSeconds: number;
  equilibrationTimeMinutes: number;
  gradient: readonly GradientPoint[];
  washTimeMinutes: number;
}): number {
  const gradientEndTime =
    gradient.length > 0 ? Math.max(...gradient.map((point) => point.time), 0) : 0;
  const mainRunMinutes = Math.max(analysisTime, gradientEndTime, 0) + Math.max(washTimeMinutes, 0);
  const minimumTimeoutSeconds = Math.ceil(
    (mainRunMinutes + Math.max(equilibrationTimeMinutes, 0) + RESULT_WAIT_BUFFER_MINUTES) * 60
  );

  return Math.max(configuredTimeoutSeconds, minimumTimeoutSeconds);
}

function validateMeasurementProgram(gradient: readonly GradientPoint[], analysisTime: number): void {
  const gradientEndTime =
    gradient.length > 0 ? Math.max(...gradient.map((point) => point.time), 0) : 0;

  if (analysisTime + 1e-9 < gradientEndTime) {
    throw new Error(
      `analysis-time (${analysisTime.toFixed(2)} min) は最終グラジエント時刻 (${gradientEndTime.toFixed(
        2
      )} min) 以上にしてください。`
    );
  }
}

function buildLcTimeProgram(
  gradient: readonly GradientPoint[],
  analysisTime: number,
  washConc: number,
  washTimeMinutes: number
): string {
  const parts = gradient.map((point) => `${point.time.toFixed(2)},B.Conc,${point.conc.toFixed(1)}`);
  let endTime = gradient.length > 0 ? Math.max(...gradient.map((point) => point.time)) : analysisTime;

  if (washTimeMinutes > 0) {
    const washStartTime = endTime + 0.01;
    const washEndTime = endTime + washTimeMinutes;
    parts.push(`${washStartTime.toFixed(2)},B.Conc,${washConc.toFixed(1)}`);
    parts.push(`${washEndTime.toFixed(2)},B.Conc,${washConc.toFixed(1)}`);
    parts.push(`Time,${washEndTime.toFixed(2)}`);
    parts.push(`AcqEnd,${washEndTime.toFixed(2)}`);
    return parts.join(";");
  }

  endTime = Math.max(endTime, analysisTime);
  parts.push(`Time,${endTime.toFixed(2)}`);
  parts.push(`AcqEnd,${endTime.toFixed(2)}`);
  return parts.join(";");
}

function buildIsocraticLcTimeProgram(conc: number, durationMinutes: number): string {
  return [
    `0.00,B.Conc,${conc.toFixed(1)}`,
    `${durationMinutes.toFixed(2)},B.Conc,${conc.toFixed(1)}`,
    `Time,${durationMinutes.toFixed(2)}`,
    `AcqEnd,${durationMinutes.toFixed(2)}`
  ].join(";");
}

async function createBatchFile({
  equilibrationTimeMinutes,
  initialConc,
  lcTimeProgram,
  outputPath,
  templatePath
}: {
  equilibrationTimeMinutes: number;
  initialConc: number;
  lcTimeProgram: string;
  outputPath: string;
  templatePath: string;
}): Promise<number> {
  const template = await fs.readFile(templatePath);
  const lines = splitPreservingBinaryText(template.toString("latin1"));
  const startRowNo = parseStartRowNumber(lines);
  const { dataRows, headerLine } = parseBatchTable(lines);

  if (dataRows.length === 0) {
    throw new Error("Batch template に [Batch Table] の data row がありません。");
  }

  const firstRowColumns = splitTabColumns(dataRows[0] ?? "", 0);
  const lcTimeProgramColumnIndex = firstRowColumns.findIndex((column) => column.includes("B.Conc"));

  if (lcTimeProgramColumnIndex < 0) {
    throw new Error("Batch template の LC time program 列を検出できません。");
  }

  const generatedRows: string[] = [];
  for (const row of dataRows) {
    const columns = splitTabColumns(row, firstRowColumns.length);

    if (equilibrationTimeMinutes > 0) {
      generatedRows.push(
        buildBatchTableRow({
          columns,
          lcTimeProgram: buildIsocraticLcTimeProgram(initialConc, equilibrationTimeMinutes),
          lcTimeProgramColumnIndex,
          sampleName: "Equilibration",
          setVialNoToMinusOne: true
        })
      );
    }

    generatedRows.push(
      buildBatchTableRow({
        columns,
        lcTimeProgram,
        lcTimeProgramColumnIndex,
        sampleName: null,
        setVialNoToMinusOne: false
      })
    );
  }

  const endRowNo = startRowNo + generatedRows.length - 1;
  const nextLines: string[] = [];
  let inStartRowSection = false;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const trimmed = line.trim();

    if (isSectionHeaderLine(trimmed)) {
      inStartRowSection = trimmed.toLowerCase() === "[start row]";
    }

    if (inStartRowSection && line.toLowerCase().startsWith("end to #")) {
      nextLines.push(`End to #\t${endRowNo}`);
      continue;
    }

    if (trimmed.toLowerCase() === "[batch table]") {
      nextLines.push(line);
      nextLines.push(`# of Row\t${generatedRows.length + 1}`);
      nextLines.push(headerLine);
      nextLines.push(...generatedRows);

      index += 1;
      while (index < lines.length && !isSectionHeaderLine((lines[index] ?? "").trim())) {
        index += 1;
      }

      if (index < lines.length) {
        index -= 1;
      }

      continue;
    }

    nextLines.push(line);
  }

  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  const content = Buffer.from(nextLines.join("\r\n"), "latin1");
  await fs.writeFile(outputPath, content);
  return generatedRows.length;
}

function parseStartRowNumber(lines: readonly string[]): number {
  let inStartRowSection = false;

  for (const line of lines) {
    const trimmed = line.trim();

    if (isSectionHeaderLine(trimmed)) {
      inStartRowSection = trimmed.toLowerCase() === "[start row]";
      continue;
    }

    if (!inStartRowSection || !line.toLowerCase().startsWith("# of row")) {
      continue;
    }

    const value = line.split("\t")[1];
    const parsed = readInteger(value);

    if (parsed !== null) {
      return parsed;
    }
  }

  return 1;
}

function parseBatchTable(lines: readonly string[]): { dataRows: string[]; headerLine: string } {
  let inBatchTableSection = false;
  let headerLine: string | null = null;
  const dataRows: string[] = [];

  for (const line of lines) {
    const trimmed = line.trim();

    if (isSectionHeaderLine(trimmed)) {
      if (trimmed.toLowerCase() === "[batch table]") {
        inBatchTableSection = true;
        headerLine = null;
        dataRows.length = 0;
        continue;
      }

      if (inBatchTableSection) {
        break;
      }

      continue;
    }

    if (!inBatchTableSection || trimmed.length === 0 || line.startsWith("#")) {
      continue;
    }

    if (headerLine === null) {
      headerLine = line;
      continue;
    }

    dataRows.push(line);
  }

  if (headerLine === null) {
    throw new Error("Batch template に [Batch Table] header がありません。");
  }

  return { dataRows, headerLine };
}

function buildBatchTableRow({
  columns,
  lcTimeProgram,
  lcTimeProgramColumnIndex,
  sampleName,
  setVialNoToMinusOne
}: {
  columns: readonly string[];
  lcTimeProgram: string;
  lcTimeProgramColumnIndex: number;
  sampleName: string | null;
  setVialNoToMinusOne: boolean;
}): string {
  const nextColumns = [...columns];
  nextColumns[lcTimeProgramColumnIndex] = lcTimeProgram;

  if (setVialNoToMinusOne && nextColumns.length > 2) {
    nextColumns[2] = "-1";
  }

  if (sampleName && nextColumns.length > 3) {
    nextColumns[3] = sampleName;
  }

  return nextColumns.join("\t");
}

async function waitForAsciiData({
  completedFolder,
  expectedBatchRuns,
  pollingIntervalSeconds,
  startedAtEpochMs,
  timeoutSeconds
}: {
  completedFolder: string;
  expectedBatchRuns: number;
  pollingIntervalSeconds: number;
  startedAtEpochMs: number;
  timeoutSeconds: number;
}): Promise<string> {
  const deadline = Date.now() + timeoutSeconds * 1000;
  let overwriteCount = 0;
  let lastSeenWriteMs = 0;

  while (Date.now() < deadline) {
    const outputFolder = (await findLatestDateFolder(completedFolder)) ?? completedFolder;
    const asciiFiles = (await findAsciiDataFiles(outputFolder))
      .filter((file) => file.modifiedAtEpochMs >= startedAtEpochMs - 2000)
      .sort((left, right) => right.modifiedAtEpochMs - left.modifiedAtEpochMs);

    if (asciiFiles.length > 0) {
      let sampleInfoReadable = false;

      for (const file of asciiFiles) {
        if (!(await isFileStable(file.path))) {
          continue;
        }

        const sampleInformation = await tryReadSampleInformation(file.path);

        if (sampleInformation !== null) {
          sampleInfoReadable = true;
          if (sampleInformation.vialNumber === -1) {
            continue;
          }

          return file.path;
        }
      }

      if (!sampleInfoReadable) {
        if (asciiFiles.length >= Math.max(expectedBatchRuns, 1) && (await isFileStable(asciiFiles[0].path))) {
          return asciiFiles[0].path;
        }

        if (asciiFiles.length === 1 && (await isFileStable(asciiFiles[0].path))) {
          const writeMs = asciiFiles[0].modifiedAtEpochMs;
          if (writeMs > lastSeenWriteMs) {
            overwriteCount += 1;
            lastSeenWriteMs = writeMs;
          }

          if (overwriteCount >= Math.max(expectedBatchRuns, 1)) {
            return asciiFiles[0].path;
          }
        }
      }
    }

    await delay(Math.max(pollingIntervalSeconds, 1) * 1000);
  }

  throw new Error(
    `ASCIIData output が ${timeoutSeconds} 秒以内に検出されませんでした。CompletedFolder: ${completedFolder}`
  );
}

async function findLatestDateFolder(completedFolder: string): Promise<string | null> {
  const entries = await fs.readdir(completedFolder, { withFileTypes: true }).catch(() => null);

  if (!entries) {
    return null;
  }

  const candidates = entries
    .filter((entry) => entry.isDirectory() && /^\d{8}$/u.test(entry.name))
    .map((entry) => entry.name)
    .sort((left, right) => right.localeCompare(left));

  return candidates[0] ? path.join(completedFolder, candidates[0]) : null;
}

async function findAsciiDataFiles(
  folder: string
): Promise<Array<{ modifiedAtEpochMs: number; path: string }>> {
  const results: Array<{ modifiedAtEpochMs: number; path: string }> = [];

  await collectAsciiFiles(folder, results);
  return results;
}

async function collectAsciiFiles(
  folder: string,
  results: Array<{ modifiedAtEpochMs: number; path: string }>
): Promise<void> {
  const entries = await fs.readdir(folder, { withFileTypes: true }).catch(() => null);

  if (!entries) {
    return;
  }

  for (const entry of entries) {
    const entryPath = path.join(folder, entry.name);

    if (entry.isDirectory()) {
      await collectAsciiFiles(entryPath, results);
      continue;
    }

    if (!entry.isFile() || !ASCII_DATA_PATTERN.test(entry.name)) {
      continue;
    }

    const stats = await fs.stat(entryPath).catch(() => null);
    if (stats) {
      results.push({
        modifiedAtEpochMs: stats.mtimeMs,
        path: entryPath
      });
    }
  }
}

async function isFileStable(filePath: string): Promise<boolean> {
  const first = await fs.stat(filePath).catch(() => null);

  if (!first) {
    return false;
  }

  await delay(750);
  const second = await fs.stat(filePath).catch(() => null);
  return Boolean(second && second.size === first.size && second.mtimeMs === first.mtimeMs);
}

async function tryReadSampleInformation(
  filePath: string
): Promise<{ sampleName: string; vialNumber: number | null } | null> {
  const lines = await readBinaryTextLines(filePath);
  const section = findFirstSection(lines, /^\[Sample Information\]$/u);

  if (!section) {
    return null;
  }

  let sampleName = "";
  let vialNumber: number | null = null;

  for (const line of section) {
    const parts = splitDelimitedLine(line);
    const key = parts[0]?.trim() ?? "";
    const value = parts[1]?.trim() ?? "";

    if (key.toLowerCase() === "sample name") {
      sampleName = value;
      continue;
    }

    if (key.toLowerCase() === "vial#" || key.toLowerCase() === "vial #") {
      vialNumber = readInteger(value);
    }
  }

  return sampleName || vialNumber !== null ? { sampleName, vialNumber } : null;
}

async function parseAsciiDataFile(filePath: string): Promise<AsciiDataResult> {
  const lines = await readBinaryTextLines(filePath);
  const chromatogramSection = findFirstSection(lines, /^\[LC Chromatogram\(.*\)\]$/u);
  const peakTableSection = findFirstSection(lines, /^\[Peak Table\(.*\)\]$/u);

  return {
    chromatogram: chromatogramSection
      ? parseChromatogramSection(chromatogramSection)
      : createEmptyChromatogram(),
    peaks: peakTableSection ? parsePeakTableSection(peakTableSection) : []
  };
}

function parseChromatogramSection(lines: readonly string[]): AsciiChromatogramData {
  const result = createEmptyChromatogram();
  let intensityMultiplier = 1;
  let inDataSection = false;

  for (const line of lines) {
    const trimmed = line.trim();

    if (trimmed.length === 0) {
      continue;
    }

    const parts = splitDelimitedLine(trimmed);
    const key = parts[0]?.trim() ?? "";
    const value = parts[1]?.trim() ?? "";

    if (!inDataSection) {
      if (key === "Start Time(min)") {
        result.startTime = readNumber(value) ?? 0;
      } else if (key === "End Time(min)") {
        result.endTime = readNumber(value) ?? 0;
      } else if (key === "Intensity Units") {
        result.intensityUnits = value;
      } else if (key === "Intensity Multiplier") {
        intensityMultiplier = readNumber(value) ?? 1;
      } else if (key === "Wavelength(nm)") {
        result.wavelength = value;
      } else if (key === "R.Time (min)") {
        inDataSection = true;
      }

      continue;
    }

    const time = readNumber(parts[0]?.trim());
    const signal = readNumber(parts[1]?.trim());

    if (time !== null && signal !== null) {
      result.time.push(time);
      result.signal.push(signal * intensityMultiplier);
    }
  }

  return result;
}

function parsePeakTableSection(lines: readonly string[]): AsciiPeakData[] {
  const peaks: AsciiPeakData[] = [];
  let header: string[] | null = null;

  for (const line of lines) {
    const trimmed = line.trim();

    if (trimmed.length === 0) {
      continue;
    }

    const parts = splitDelimitedLine(trimmed).map((part) => part.trim());

    if ((parts[0] ?? "") === "# of Peaks") {
      continue;
    }

    if (header === null) {
      if (parts.includes("Peak#") && parts.includes("R.Time")) {
        header = parts;
      }
      continue;
    }

    const peakId = readInteger(getColumnValue(parts, header, "Peak#"));

    if (peakId === null) {
      continue;
    }

    const resolution = readNumber(getColumnValue(parts, header, "Resolution"));
    peaks.push({
      area: readNumber(getColumnValue(parts, header, "Area")) ?? 0,
      endTime: readNumber(getColumnValue(parts, header, "F.Time")) ?? 0,
      height: readNumber(getColumnValue(parts, header, "Height")) ?? 0,
      peakId,
      resolution: resolution && resolution > 0 ? resolution : null,
      retentionTime: readNumber(getColumnValue(parts, header, "R.Time")) ?? 0,
      startTime: readNumber(getColumnValue(parts, header, "I.Time")) ?? 0
    });
  }

  return peaks;
}

function getColumnValue(row: readonly string[], header: readonly string[], name: string): string | null {
  const index = header.indexOf(name);
  return index >= 0 ? row[index] ?? null : null;
}

async function writeMeasurementOutputs({
  asciiDataPath,
  outputDirectoryPath,
  parsed
}: {
  asciiDataPath: string;
  outputDirectoryPath: string;
  parsed: AsciiDataResult;
}): Promise<void> {
  const inputFolder = path.join(outputDirectoryPath, "input");
  const rawFolder = path.join(outputDirectoryPath, "raw");

  await Promise.all([
    fs.mkdir(inputFolder, { recursive: true }),
    fs.mkdir(rawFolder, { recursive: true })
  ]);
  await Promise.all([
    copyDirectory(path.dirname(asciiDataPath), rawFolder),
    writeChromatogramCsv(path.join(outputDirectoryPath, "chromatogram.csv"), parsed.chromatogram),
    writePeaksCsv(path.join(outputDirectoryPath, "peaks.csv"), parsed.peaks),
    fs.writeFile(
      path.join(outputDirectoryPath, "result.json"),
      JSON.stringify(parsed, null, 2),
      "utf8"
    ),
    writePlotlyReportHtml(path.join(outputDirectoryPath, "00_report.html"), parsed)
  ]);
}

async function writeInputSnapshots({
  batchSourcePath,
  methodSourcePath,
  outputDirectoryPath
}: {
  batchSourcePath: string;
  methodSourcePath: string;
  outputDirectoryPath: string;
}): Promise<void> {
  const inputFolder = path.join(outputDirectoryPath, "input");
  await fs.mkdir(inputFolder, { recursive: true });
  await Promise.all([
    fs.copyFile(batchSourcePath, path.join(inputFolder, BATCH_OUTPUT_FILENAME)),
    fs.copyFile(methodSourcePath, path.join(inputFolder, METHOD_OUTPUT_FILENAME))
  ]);
}

async function copyDirectory(sourceDirectoryPath: string, destinationDirectoryPath: string): Promise<void> {
  await fs.mkdir(destinationDirectoryPath, { recursive: true });
  const entries = await fs.readdir(sourceDirectoryPath, { withFileTypes: true });

  for (const entry of entries) {
    const sourcePath = path.join(sourceDirectoryPath, entry.name);
    const destinationPath = path.join(destinationDirectoryPath, entry.name);

    if (entry.isDirectory()) {
      await copyDirectory(sourcePath, destinationPath);
      continue;
    }

    if (entry.isFile()) {
      await fs.copyFile(sourcePath, destinationPath);
    }
  }
}

async function writeChromatogramCsv(
  filePath: string,
  chromatogram: AsciiChromatogramData
): Promise<void> {
  const rows = ["Time(min),Signal"];
  const count = Math.min(chromatogram.time.length, chromatogram.signal.length);

  for (let index = 0; index < count; index += 1) {
    rows.push(`${formatCsvNumber(chromatogram.time[index] ?? 0)},${formatCsvNumber(chromatogram.signal[index] ?? 0)}`);
  }

  await fs.writeFile(filePath, `${rows.join("\n")}\n`, "utf8");
}

async function writePeaksCsv(filePath: string, peaks: readonly AsciiPeakData[]): Promise<void> {
  const rows = ["Peak#,R.Time(min),I.Time(min),F.Time(min),Area,Height,Resolution"];

  for (const peak of peaks) {
    rows.push(
      [
        peak.peakId.toString(),
        formatCsvNumber(peak.retentionTime),
        formatCsvNumber(peak.startTime),
        formatCsvNumber(peak.endTime),
        formatCsvNumber(peak.area),
        formatCsvNumber(peak.height),
        peak.resolution === null ? "" : formatCsvNumber(peak.resolution)
      ].join(",")
    );
  }

  await fs.writeFile(filePath, `${rows.join("\n")}\n`, "utf8");
}

async function writePlotlyReportHtml(filePath: string, parsed: AsciiDataResult): Promise<void> {
  const payload = JSON.stringify({
    chromatogram: parsed.chromatogram,
    peaks: parsed.peaks
  }).replace(/</gu, "\\u003c");
  const html = `<!doctype html>
<html lang="ja">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Shimadzu LC Result</title>
    <script src="https://cdn.plot.ly/plotly-2.35.2.min.js"></script>
    <style>
      :root {
        color-scheme: light;
        font-family: "Segoe UI", sans-serif;
        color: #1f1f1f;
        background: #ffffff;
      }
      body {
        margin: 0;
        padding: 14px;
        background: #ffffff;
      }
      #chromatogram {
        width: 100%;
        height: 520px;
        min-height: 360px;
      }
      .fallback {
        display: none;
        width: 100%;
        height: 420px;
        border: 1px solid #d8d8d8;
      }
      table {
        width: 100%;
        margin-top: 14px;
        border-collapse: collapse;
        font-size: 12px;
      }
      th, td {
        padding: 6px 8px;
        border: 1px solid #d8d8d8;
        text-align: right;
      }
      th {
        background: #f5f5f5;
        color: #555555;
        font-weight: 600;
      }
      th:first-child, td:first-child {
        text-align: left;
      }
    </style>
  </head>
  <body>
    <div id="chromatogram"></div>
    <svg id="fallback" class="fallback" role="img" aria-label="Chromatogram fallback"></svg>
    <table id="peaks"></table>
    <script>
      const payload = ${payload};
      const time = payload.chromatogram.time || [];
      const signal = payload.chromatogram.signal || [];
      const peaks = payload.peaks || [];

      function signalAt(target) {
        if (!time.length || !signal.length) return 0;
        if (target <= time[0]) return signal[0];
        if (target >= time[time.length - 1]) return signal[signal.length - 1];
        for (let index = 0; index < time.length - 1; index += 1) {
          if (time[index] <= target && target <= time[index + 1]) {
            const ratio = (target - time[index]) / (time[index + 1] - time[index]);
            return signal[index] + (signal[index + 1] - signal[index]) * ratio;
          }
        }
        return 0;
      }

      function renderPlotly() {
        if (!window.Plotly) {
          renderFallback();
          return;
        }

        const peakMarker = {
          mode: "markers+text",
          name: "Peaks",
          text: peaks.map((peak) => String(peak.peakId)),
          textposition: "top center",
          type: "scatter",
          x: peaks.map((peak) => peak.retentionTime),
          y: peaks.map((peak) => signalAt(peak.retentionTime)),
          marker: { color: "#c2410c", size: 7 }
        };
        const shapes = peaks
          .filter((peak) => peak.startTime || peak.endTime)
          .map((peak) => ({
            fillcolor: "rgba(0, 120, 212, 0.08)",
            line: { width: 0 },
            type: "rect",
            x0: peak.startTime,
            x1: peak.endTime,
            xref: "x",
            y0: 0,
            y1: 1,
            yref: "paper"
          }));

        window.Plotly.newPlot(
          "chromatogram",
          [
            {
              line: { color: "#0078d4", width: 1.6 },
              mode: "lines",
              name: "Chromatogram",
              type: "scatter",
              x: time,
              y: signal
            },
            peakMarker
          ],
          {
            autosize: true,
            margin: { l: 64, r: 20, t: 28, b: 56 },
            paper_bgcolor: "#ffffff",
            plot_bgcolor: "#ffffff",
            shapes,
            showlegend: true,
            xaxis: { title: "Time (min)", zeroline: false },
            yaxis: { title: payload.chromatogram.intensityUnits || "Signal", zeroline: false }
          },
          { displaylogo: false, responsive: true }
        );
      }

      function renderFallback() {
        const svg = document.getElementById("fallback");
        const plot = document.getElementById("chromatogram");
        plot.style.display = "none";
        svg.style.display = "block";
        const width = 960;
        const height = 420;
        const pad = { left: 54, right: 18, top: 18, bottom: 42 };
        const minX = Math.min(...time, 0);
        const maxX = Math.max(...time, 1);
        const minY = Math.min(...signal, 0);
        const maxY = Math.max(...signal, 1);
        const scaleX = (value) => pad.left + ((value - minX) / Math.max(maxX - minX, 1e-9)) * (width - pad.left - pad.right);
        const scaleY = (value) => height - pad.bottom - ((value - minY) / Math.max(maxY - minY, 1e-9)) * (height - pad.top - pad.bottom);
        const pathData = time.map((x, index) => \`\${index === 0 ? "M" : "L"}\${scaleX(x).toFixed(2)},\${scaleY(signal[index] || 0).toFixed(2)}\`).join(" ");
        svg.setAttribute("viewBox", \`0 0 \${width} \${height}\`);
        svg.innerHTML = \`
          <rect x="0" y="0" width="\${width}" height="\${height}" fill="#fff" />
          <line x1="\${pad.left}" y1="\${height - pad.bottom}" x2="\${width - pad.right}" y2="\${height - pad.bottom}" stroke="#888" />
          <line x1="\${pad.left}" y1="\${pad.top}" x2="\${pad.left}" y2="\${height - pad.bottom}" stroke="#888" />
          <path d="\${pathData}" fill="none" stroke="#0078d4" stroke-width="2" />
        \`;
      }

      function renderPeakTable() {
        const table = document.getElementById("peaks");
        const rows = [
          "<thead><tr><th>Peak#</th><th>R.Time</th><th>I.Time</th><th>F.Time</th><th>Area</th><th>Height</th><th>Resolution</th></tr></thead>",
          "<tbody>",
          ...peaks.map((peak) => \`<tr><td>\${peak.peakId}</td><td>\${formatNumber(peak.retentionTime)}</td><td>\${formatNumber(peak.startTime)}</td><td>\${formatNumber(peak.endTime)}</td><td>\${formatNumber(peak.area)}</td><td>\${formatNumber(peak.height)}</td><td>\${peak.resolution == null ? "" : formatNumber(peak.resolution)}</td></tr>\`),
          "</tbody>"
        ];
        table.innerHTML = rows.join("");
      }

      function formatNumber(value) {
        return typeof value === "number" && Number.isFinite(value) ? value.toLocaleString(undefined, { maximumFractionDigits: 3 }) : "";
      }

      renderPlotly();
      renderPeakTable();
    </script>
  </body>
</html>
`;

  await fs.writeFile(filePath, html, "utf8");
}

function findFirstSection(lines: readonly string[], sectionPattern: RegExp): string[] | null {
  const startIndex = lines.findIndex((line) => sectionPattern.test(line.trim()));

  if (startIndex < 0) {
    return null;
  }

  const sectionLines: string[] = [];
  for (let index = startIndex + 1; index < lines.length; index += 1) {
    const line = lines[index] ?? "";

    if (isSectionHeaderLine(line.trim())) {
      break;
    }

    sectionLines.push(line);
  }

  return sectionLines;
}

function splitDelimitedLine(line: string): string[] {
  return line.includes("\t") ? line.split("\t") : line.split(",");
}

async function readBinaryTextLines(filePath: string): Promise<string[]> {
  return splitPreservingBinaryText((await fs.readFile(filePath)).toString("latin1"));
}

async function readTextFileBestEffort(filePath: string): Promise<string> {
  const buffer = await fs.readFile(filePath);

  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    return buffer.subarray(2).toString("utf16le");
  }

  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    return buffer.subarray(3).toString("utf8");
  }

  return buffer.toString("utf8");
}

function splitPreservingBinaryText(value: string): string[] {
  return value.replace(/\r\n/gu, "\n").replace(/\r/gu, "\n").split("\n");
}

function splitTabColumns(line: string, minColumns: number): string[] {
  const columns = line.split("\t");

  while (columns.length < minColumns) {
    columns.push("");
  }

  return columns;
}

function isSectionHeaderLine(line: string): boolean {
  return line.startsWith("[") && line.endsWith("]");
}

function createEmptyChromatogram(): AsciiChromatogramData {
  return {
    endTime: 0,
    intensityUnits: "",
    signal: [],
    startTime: 0,
    time: [],
    wavelength: ""
  };
}

function formatCsvNumber(value: number): string {
  return Number.isFinite(value) ? String(value) : "";
}

function readInteger(value: unknown): number | null {
  const number = readNumber(value);
  return number === null ? null : Math.trunc(number);
}

function readPositiveNumber(value: unknown): number | null {
  const number = readNumber(value);
  return number !== null && number >= 0 ? number : null;
}

function readNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }

  if (typeof value !== "string") {
    return null;
  }

  const parsed = Number.parseFloat(value.trim());
  return Number.isFinite(parsed) ? parsed : null;
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function delay(durationMs: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, durationMs);
  });
}
