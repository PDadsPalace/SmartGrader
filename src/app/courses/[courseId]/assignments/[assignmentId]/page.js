"use client";

import { useSession } from "next-auth/react";
import { useEffect, useState, useRef } from "react";
import { usePathname, useRouter } from "next/navigation";
import { ArrowLeft, User, FileText, Settings2, Sparkles, CheckCircle2, ListChecks, Download, RefreshCw, X, AlertTriangle, UploadCloud, Zap, ZoomIn, ExternalLink, Eye, Maximize2, Minimize2, Plus, Minus, Image, Layers, HelpCircle, MessageSquare, Trash2, Edit2, ChevronDown, ChevronUp, Check, Brain, ClipboardPaste } from "lucide-react";
import Papa from "papaparse";
import stringSimilarity from "string-similarity";
import { analyzeSubmissionIntegrity, analyzeClassIntegrity, topSeverity } from "@/lib/integrityAnalysis";
import IntegrityPanel, { IntegrityBadge } from "@/components/IntegrityPanel";
import { parseTrapWords, findTrapWords, trapWordFlag, applyTrapPenalty, TRAP_FAIL_MIN } from "@/lib/trapWords";

import pkg from "../../../../../../package.json";
import { parseGoogleFormCSV } from "@/lib/formCsvParser";
import VideoScoresPaste from "@/components/VideoScoresPaste";

// localStorage is only ~5 MB. Big answer-key / directions files could fill it, and a failed save
// used to crash the whole page ("This page couldn't load"). This never throws: when storage is full
// it drops saved key/direction files from other assignments (largest first) and tries again.
function safeSetItem(key, value) {
    try { localStorage.setItem(key, value); return true; } catch { /* full or blocked */ }
    try {
        const suffix = key.slice(key.indexOf("_") + 1); // keep this assignment's own files
        const big = Object.keys(localStorage)
            .filter((k) => k !== key && (k.startsWith("rubricFile_") || k.startsWith("directionsFile_")) && !k.endsWith(`_${suffix}`))
            .sort((a, b) => (localStorage.getItem(b)?.length || 0) - (localStorage.getItem(a)?.length || 0));
        for (const k of big) {
            localStorage.removeItem(k);
            try { localStorage.setItem(key, value); return true; } catch { /* keep freeing */ }
        }
    } catch { /* ignore */ }
    console.warn(`Couldn't save ${key} — browser storage is full.`);
    return false;
}

function readImageFromClipboard(e) {
    const item = [...(e.clipboardData?.items || [])].find((it) => it.kind === "file" && /^image\/|pdf$/.test(it.type));
    return item ? item.getAsFile() : null;
}

export default function GradingWorkspace() {
    const { data: session, status } = useSession();
    const router = useRouter();
    const pathname = usePathname();

    // Extract IDs from /courses/[courseId]/assignments/[assignmentId]
    const pathParts = pathname.split("/");
    const courseId = pathParts[2];
    const assignmentId = pathParts[4];

    const [submissions, setSubmissions] = useState([]);
    const [selectedSubmission, setSelectedSubmission] = useState(null);
    const [assignmentName, setAssignmentName] = useState("");
    const [courseName, setCourseName] = useState("");

    // Grading Controls
    const [rubric, setRubric] = useState("");
    const [strictness, setStrictness] = useState(5); // 1 = Easy, 10 = Hard
    const [studentNotes, setStudentNotes] = useState("");
    const [studentGradeFloor, setStudentGradeFloor] = useState("");
    const [enableGlobalFloor, setEnableGlobalFloor] = useState(false);
    const [globalFloor, setGlobalFloor] = useState("50");
    // Trap words (per assignment): 2+ found in a submission = Lens copy → grade 0
    const [trapWordsInput, setTrapWordsInput] = useState("");
    const trapWords = parseTrapWords(trapWordsInput);
    const trapWordsRef = useRef(trapWords);
    trapWordsRef.current = trapWords;
    const [rubricFile, setRubricFile] = useState(null);

    // Active Submission Data
    const [submissionContent, setSubmissionContent] = useState("");
    const [submissionMime, setSubmissionMime] = useState(null);
    const [submissionIsBinary, setSubmissionIsBinary] = useState(false);
    const [multipleBinaries, setMultipleBinaries] = useState([]);
    const [contentLoading, setContentLoading] = useState(false);

    // States
    const [loading, setLoading] = useState(true);
    const [grading, setGrading] = useState(false);
    const [error, setError] = useState(null);
    const [aiFeedback, setAiFeedback] = useState(null);
    const [generateFeedback, setGenerateFeedback] = useState(false);
    const [pastExemplars, setPastExemplars] = useState([]);

    // Hover Preview & Multi-Page Zoom State for Attachments
    const [hoveredPreview, setHoveredPreview] = useState(null);
    const [previewSize, setPreviewSize] = useState("normal"); // 'normal' | 'large' | 'fullscreen'
    const [previewZoom, setPreviewZoom] = useState(1); // 1, 1.25, 1.5, 2
    const [previewMode, setPreviewMode] = useState("image"); // 'image' | 'doc'
    const leaveTimerRef = useRef(null);

    const getDriveFileId = (att) => {
        if (att?.driveFile?.id) return att.driveFile.id;
        if (att?.id) return att.id;
        const link = att?.driveFile?.alternateLink || att?.alternateLink || "";
        const match = link.match(/\/d\/([a-zA-Z0-9_-]+)/) || link.match(/id=([a-zA-Z0-9_-]+)/);
        return match ? match[1] : null;
    };

    const getHighResThumbnailUrl = (url) => {
        if (!url) return "";
        if (url.includes("=s")) {
            return url.replace(/=s\d+/, "=s1600");
        }
        if (url.includes("=w")) {
            return url.replace(/=w\d+-h\d+/, "=s1600");
        }
        return url + (url.includes("?") ? "&s=1600" : "=s1600");
    };

    const calculatePreviewPosition = (rect, currentSize = previewSize) => {
        const previewWidth = currentSize === "large" ? 700 : 460;
        const estimatedHeight = currentSize === "large" ? 640 : 540;
        const viewportHeight = typeof window !== 'undefined' ? window.innerHeight : 900;
        const viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 1200;

        // Horizontal position: default to right of target, fall back to left or centered
        let left = rect ? rect.right + 12 : Math.round((viewportWidth - previewWidth) / 2);
        if (rect && left + previewWidth > viewportWidth - 20) {
            left = Math.max(10, rect.left - previewWidth - 12);
        }

        // Vertical position:
        // Calculate a safe vertically-centered position in the viewport (upper-middle area)
        const centeredTop = Math.max(20, Math.round((viewportHeight - estimatedHeight) / 2));

        let top = rect ? Math.max(20, rect.top - 40) : centeredTop;

        // If the hovered student card is far down the page (lower 40% of screen)
        // OR if rect.top + estimatedHeight would push the preview below the viewport bottom,
        // automatically position the preview in the upper/middle centered viewport area!
        if (rect) {
            if (rect.top > viewportHeight * 0.4 || top + estimatedHeight > viewportHeight - 30) {
                top = centeredTop;
            }
        }

        // Hard clamp so preview top is never < 20px and bottom never overflows viewport
        const maxAllowedTop = Math.max(20, viewportHeight - estimatedHeight - 20);
        top = Math.max(20, Math.min(top, maxAllowedTop));

        return { left, top };
    };

    const handleThumbnailMouseEnter = (e, att, studentName) => {
        if (leaveTimerRef.current) {
            clearTimeout(leaveTimerRef.current);
        }

        const rect = e.currentTarget.getBoundingClientRect();
        const rawUrl = att.driveFile?.thumbnailUrl || att.thumbnailUrl;
        if (!rawUrl) return;

        const highRes = getHighResThumbnailUrl(rawUrl);
        const fileId = getDriveFileId(att);

        const { left, top } = calculatePreviewPosition(rect, previewSize);

        setHoveredPreview({
            url: `/api/drive/thumbnail?url=${encodeURIComponent(rawUrl)}`,
            highResUrl: `/api/drive/thumbnail?url=${encodeURIComponent(highRes)}`,
            fileId: fileId,
            iframeUrl: fileId ? `https://drive.google.com/file/d/${fileId}/preview` : null,
            title: att.driveFile?.title || att.title || "Submission Attachment",
            studentName: studentName || "Student Submission",
            alternateLink: att.driveFile?.alternateLink || att.alternateLink,
            rect: rect,
            x: left,
            y: top
        });
    };

    const handleThumbnailMouseLeave = () => {
        leaveTimerRef.current = setTimeout(() => {
            setHoveredPreview(null);
        }, 500); // 500ms grace period so moving cursor to centered preview is smooth and easy
    };

    const handlePopoverMouseEnter = () => {
        if (leaveTimerRef.current) {
            clearTimeout(leaveTimerRef.current);
        }
    };

    const handlePopoverMouseLeave = () => {
        setHoveredPreview(null);
    };

    const handleTogglePreviewSize = () => {
        const nextSize = previewSize === 'normal' ? 'large' : previewSize === 'large' ? 'fullscreen' : 'normal';
        setPreviewSize(nextSize);
        if (hoveredPreview && hoveredPreview.rect) {
            const { left, top } = calculatePreviewPosition(hoveredPreview.rect, nextSize);
            setHoveredPreview(prev => prev ? { ...prev, x: left, y: top } : null);
        }
    };

    // Close preview on Escape key press
    useEffect(() => {
        const handleKeyDown = (e) => {
            if (e.key === "Escape" && hoveredPreview) {
                setHoveredPreview(null);
            }
        };
        window.addEventListener("keydown", handleKeyDown);
        return () => window.removeEventListener("keydown", handleKeyDown);
    }, [hoveredPreview]);
    const [batchGrading, setBatchGrading] = useState(false);
    const [batchProgress, setBatchProgress] = useState({ current: 0, total: 0 });
    const [batchResults, setBatchResults] = useState({}); // { [submissionId]: { grade, feedback } }
    const [showVideoPaste, setShowVideoPaste] = useState(false);
    // Assignment directions (what students were told to do) — sent to the AI with every grade
    const [assignmentDirections, setAssignmentDirections] = useState("");
    const [directionsFile, setDirectionsFile] = useState(null); // { data (base64), mimeType, name }
    const [directionsStatus, setDirectionsStatus] = useState(""); // "loading" | message
    const [directionsLoaded, setDirectionsLoaded] = useState(false);
    const [showDirections, setShowDirections] = useState(true);
    const stopGradingRef = useRef(false);

    // Sidebar student card DOM refs for auto-scrolling
    const studentItemRefs = useRef({});

    useEffect(() => {
        if (selectedSubmission?.id && studentItemRefs.current[selectedSubmission.id]) {
            setTimeout(() => {
                studentItemRefs.current[selectedSubmission.id]?.scrollIntoView({
                    block: 'nearest',
                    behavior: 'smooth'
                });
            }, 100);
        }
    }, [selectedSubmission?.id]);

    // Speed & Intelligence Caching & Similarity
    const submissionCacheRef = useRef({}); // { [submissionId]: docData }
    const masterKeyCacheRef = useRef({}); // { [keyStudentId]: { runtimeRubric, runtimeRubricFile } }
    const [similarityFlags, setSimilarityFlags] = useState({}); // { [subId]: Flag[] } — see src/lib/integrityAnalysis.js
    const [scanningIntegrity, setScanningIntegrity] = useState(false);
    const [scanProgress, setScanProgress] = useState({ current: 0, total: 0 });

    // Integrity Check: paste/speed/owner/Lens checks per student + shared-mistake
    // checks across the class. Pure in-browser math on data we already fetched,
    // so it takes milliseconds and never slows grading down.
    // Trap words found in a student's (text) submission. Reads the ref so async
    // grading callbacks always use the current list.
    const trapHitsFor = (subId) => {
        const words = trapWordsRef.current;
        if (!words || words.length === 0) return [];
        const c = submissionCacheRef.current[subId];
        if (!c) return [];
        // Single image/PDF submissions hold base64 in .data — nothing to search.
        if (c.isBinary && !(c.multipleBinaries && c.multipleBinaries.length)) return [];
        return findTrapWords(c.data || c.content || "", words);
    };

    const runSimilarityCheck = (subList = submissions) => {
        try {
            const roster = subList.map(sub => ({
                subId: sub.id,
                email: sub?.studentProfile?.emailAddress || null,
                name: sub?.studentProfile?.name?.fullName || null,
            }));

            const newFlags = {};
            const classEntries = [];

            subList.forEach(sub => {
                const cached = submissionCacheRef.current[sub.id];
                if (!cached) return;

                // 1. This student's own file history
                if (cached.integrity) {
                    const own = analyzeSubmissionIntegrity({
                        integrity: cached.integrity,
                        student: { subId: sub.id, email: sub?.studentProfile?.emailAddress, name: sub?.studentProfile?.name?.fullName },
                        roster,
                    });
                    if (own.length) newFlags[sub.id] = own;
                }

                // 1b. Trap words (Google Lens copy of a test sheet)
                const trapFlag = trapWordFlag(trapHitsFor(sub.id));
                if (trapFlag) newFlags[sub.id] = [trapFlag, ...(newFlags[sub.id] || [])];

                // 2. Collect text + image fingerprints for the class-wide comparison
                let text = cached.data || cached.content || "";
                if (!(text && text.length > 50 && !text.startsWith("Empty document") && !text.startsWith("See attached") && !text.includes("Google Form Responses for:"))) {
                    text = "";
                }
                const imageFingerprints = (cached.multipleBinaries || []).map(b => {
                    const raw = b.data ? (b.data.split(",")[1] || b.data) : "";
                    if (raw.length > 100) {
                        return `${raw.length}_${raw.substring(0, 150)}_${raw.substring(Math.floor(raw.length / 2), Math.floor(raw.length / 2) + 150)}_${raw.substring(raw.length - 150)}`;
                    }
                    return raw;
                }).filter(fp => fp.length > 0);

                classEntries.push({ subId: sub.id, text: text.trim(), imageFingerprints });
            });

            const classResult = analyzeClassIntegrity(classEntries);
            for (const [subId, list] of Object.entries(classResult.flags)) {
                newFlags[subId] = [...(newFlags[subId] || []), ...list];
            }

            // Strongest flags first
            const rank = { high: 0, medium: 1, low: 2 };
            for (const id of Object.keys(newFlags)) newFlags[id].sort((a, b) => rank[a.severity] - rank[b.severity]);

            setSimilarityFlags(newFlags);
        } catch (err) {
            // The integrity check must never break grading.
            console.error("Integrity check failed:", err);
        }
    };

    useEffect(() => {
        if (submissions.length) runSimilarityCheck(submissions);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [trapWordsInput]);

    // Load every student's file (without grading) and run the Integrity Check.
    const handleScanIntegrity = async () => {
        if (submissions.length === 0 || scanningIntegrity) return;
        const toFetch = submissions.filter(sub => !submissionCacheRef.current[sub.id] && (sub.assignmentSubmission?.attachments?.length || 0) > 0);
        setScanningIntegrity(true);
        setScanProgress({ current: 0, total: toFetch.length });
        let done = 0;
        let cursor = 0;
        const worker = async () => {
            while (cursor < toFetch.length) {
                const sub = toFetch[cursor++];
                try {
                    const res = await fetch(`/api/courses/${courseId}/assignments/${assignmentId}/submissions/${sub.id}`);
                    if (res.ok) {
                        submissionCacheRef.current[sub.id] = await res.json();
                    }
                } catch (e) {
                    console.warn("Integrity scan: couldn't load", sub.id, e);
                }
                done++;
                setScanProgress({ current: done, total: toFetch.length });
            }
        };
        await Promise.all(Array(Math.min(6, Math.max(1, toFetch.length))).fill(null).map(worker));
        runSimilarityCheck(submissions);
        setScanningIntegrity(false);
    };

    const flaggedCount = Object.values(similarityFlags).filter(list => {
        const lvl = topSeverity(list);
        return lvl === "high" || lvl === "medium";
    }).length;

    // Sync to Classroom
    const [isSyncing, setIsSyncing] = useState(false);
    const [syncProgress, setSyncProgress] = useState({ current: 0, total: 0 });

    // Phase 12: PowerSchool CSV Formatter
    const [rosterMap, setRosterMap] = useState(null);
    const [showRosterModal, setShowRosterModal] = useState(false);
    const [rosterSetupError, setRosterSetupError] = useState("");
    const [assignmentInfo, setAssignmentInfo] = useState(null); // Full assignment object

    const [useStudentAsKey, setUseStudentAsKey] = useState(false);
    const [keyStudentId, setKeyStudentId] = useState("");
    const [filterMode, setFilterMode] = useState("All");

    // Google Form Integration UI Modal
    const [showFormModal, setShowFormModal] = useState(false);

    // Bypass Features
    const [bypassMissingWork, setBypassMissingWork] = useState(false);
    const [missingWorkGrade, setMissingWorkGrade] = useState("0");
    const [applyLatePenalty, setApplyLatePenalty] = useState(false);
    const [latePenalty, setLatePenalty] = useState("10");

    // EdPuzzle / External Grade Mode
    const [isEdpuzzleMode, setIsEdpuzzleMode] = useState(false);
    const [importingGrades, setImportingGrades] = useState(false);
    const [importedCount, setImportedCount] = useState(0);

    // Direct Response CSV Import Modals & AI Rubric Generator State
    const [showFormsCsvModal, setShowFormsCsvModal] = useState(false);
    const [formsCsvError, setFormsCsvError] = useState("");
    const [showEdpuzzleCsvModal, setShowEdpuzzleCsvModal] = useState(false);
    const [edpuzzleCsvError, setEdpuzzleCsvError] = useState("");
    const [generatingRubric, setGeneratingRubric] = useState(false);
    const [smartGuessingRubric, setSmartGuessingRubric] = useState(false);
    const [selectedSimilarityMatch, setSelectedSimilarityMatch] = useState(null);

    // Mixed-format Google Form metadata (populated when a MIXED form is loaded)
    const [mixedFormMeta, setMixedFormMeta] = useState(null);

    // Privacy Mode (Restricted)
    const [privacyMode, setPrivacyMode] = useState(false);

    // Learned Rules across classes
    const [learnedRules, setLearnedRules] = useState([]);
    const [showLearnedRulesPanel, setShowLearnedRulesPanel] = useState(true);
    const [newRuleInput, setNewRuleInput] = useState("");
    const [editingRuleId, setEditingRuleId] = useState(null);
    const [editingRuleText, setEditingRuleText] = useState("");

    // Global Student Key across classes
    const [carryKeyToAllClasses, setCarryKeyToAllClasses] = useState(true);
    const [showKeyOverrideModal, setShowKeyOverrideModal] = useState(false);
    const [pendingKeyStudentId, setPendingKeyStudentId] = useState("");
    const [globalKeyActiveBanner, setGlobalKeyActiveBanner] = useState(null);

    // AI Grade Explanation & Interactive Feedback Modal
    const [showExplainModal, setShowExplainModal] = useState(false);
    const [explainLoading, setExplainLoading] = useState(false);
    const [explainText, setExplainText] = useState("");
    const [teacherRuleInput, setTeacherRuleInput] = useState("");
    const [savingRuleAndRegrading, setSavingRuleAndRegrading] = useState(false);
    const [regradeSuccessMsg, setRegradeSuccessMsg] = useState("");

    useEffect(() => {
        if (status === "unauthenticated") {
            router.push("/");
        }
    }, [status, router]);

    // Load saved rubric and strictness on mount (Wait for assignmentName)
    useEffect(() => {
        if (assignmentName) {
            const savedRubric = localStorage.getItem(`rubric_${assignmentName}`);
            if (savedRubric) setRubric(savedRubric);

            const savedStrictness = localStorage.getItem(`strictness_${assignmentName}`);
            if (savedStrictness) setStrictness(parseInt(savedStrictness));

            const savedFile = localStorage.getItem(`rubricFile_${assignmentName}`);
            if (savedFile) {
                try {
                    setRubricFile(JSON.parse(savedFile));
                } catch (e) {
                    console.error("Failed to parse rubric file from local storage", e);
                }
            }

            const savedBypass = localStorage.getItem(`bypassMissing_${assignmentName}`);
            if (savedBypass) setBypassMissingWork(savedBypass === 'true');

            const savedMissingGrade = localStorage.getItem(`missingWorkGrade_${assignmentName}`);
            if (savedMissingGrade) setMissingWorkGrade(savedMissingGrade);

            const savedApplyLate = localStorage.getItem(`applyLatePenalty_${assignmentName}`);
            if (savedApplyLate) setApplyLatePenalty(savedApplyLate === 'true');

            const savedLatePenalty = localStorage.getItem(`latePenalty_${assignmentName}`);
            if (savedLatePenalty) setLatePenalty(savedLatePenalty);

            const savedEnableGlobalFloor = localStorage.getItem(`enableGlobalFloor_${assignmentName}`);
            if (savedEnableGlobalFloor) setEnableGlobalFloor(savedEnableGlobalFloor === 'true');

            const savedGlobalFloor = localStorage.getItem(`globalFloor_${assignmentName}`);
            if (savedGlobalFloor) setGlobalFloor(savedGlobalFloor);

            setTrapWordsInput(localStorage.getItem(`trapWords_${assignmentName}`) || "");
            
            const savedPrivacyMode = localStorage.getItem('privacyMode');
            if (savedPrivacyMode) setPrivacyMode(savedPrivacyMode === 'true');

            const savedGenFeedback = localStorage.getItem('pref_generateFeedback');
            if (savedGenFeedback !== null) setGenerateFeedback(savedGenFeedback === 'true');

            // Load teacher grading exemplars for this assignment title across classes
            const exemplarKey = `exemplars_${assignmentName.toLowerCase().trim()}`;
            try {
                const savedEx = localStorage.getItem(exemplarKey);
                if (savedEx) setPastExemplars(JSON.parse(savedEx));
            } catch (e) {
                console.error("Failed to parse past exemplars", e);
            }

            // Load learned rules for this assignment title across classes
            const rulesKey = `learned_rules_${assignmentName.toLowerCase().trim()}`;
            try {
                const savedRules = localStorage.getItem(rulesKey);
                if (savedRules) setLearnedRules(JSON.parse(savedRules));
            } catch (e) {
                console.error("Failed to parse learned rules", e);
            }

            const savedShowRules = localStorage.getItem('pref_showLearnedRulesPanel');
            if (savedShowRules !== null) setShowLearnedRulesPanel(savedShowRules === 'true');

            // Load global master key for this assignment title if available
            const masterKeyStorageKey = `master_key_${assignmentName.toLowerCase().trim()}`;
            try {
                const savedMasterKey = localStorage.getItem(masterKeyStorageKey);
                if (savedMasterKey) {
                    const parsedMasterKey = JSON.parse(savedMasterKey);
                    if (parsedMasterKey && parsedMasterKey.applyToAllClasses) {
                        setGlobalKeyActiveBanner(parsedMasterKey);
                        if (parsedMasterKey.studentId) {
                            setUseStudentAsKey(true);
                            setKeyStudentId(parsedMasterKey.studentId);
                        }
                    }
                }
            } catch (e) {
                console.error("Failed to load global master key", e);
            }
        }
    }, [assignmentName]);

    // Assignment directions: load saved copy, otherwise pull them from Classroom once
    const loadDirectionsFromClassroom = async (replace = true) => {
        setDirectionsStatus("loading");
        try {
            const res = await fetch(`/api/courses/${courseId}/assignments/${assignmentId}/directions`, { cache: "no-store" });
            const json = await res.json();
            if (!res.ok) throw new Error(json.error || "Couldn't load directions.");
            if (!json.text && !json.file) { setDirectionsStatus("This assignment has no directions in Classroom. Type or paste them below, or attach a file."); return; }
            if (replace) setAssignmentDirections(json.text || "");
            if (json.file) setDirectionsFile(json.file);
            setDirectionsStatus(json.sources?.length ? `Loaded from Classroom (${["description", ...json.sources].filter((x, i) => i > 0 || json.hasDescription).join(", ")}).` : "Loaded from Classroom.");
        } catch (e) { setDirectionsStatus(e.message); }
    };

    useEffect(() => {
        if (!assignmentName || !courseId || !assignmentId || directionsLoaded) return;
        setDirectionsLoaded(true);
        let saved = null, savedFile = null;
        try { saved = localStorage.getItem(`directions_${assignmentName}`); savedFile = JSON.parse(localStorage.getItem(`directionsFile_${assignmentName}`) || "null"); } catch { /* ignore */ }
        if (saved !== null) {
            setAssignmentDirections(saved);
            if (savedFile) setDirectionsFile(savedFile);
        } else {
            loadDirectionsFromClassroom();
        }
    }, [assignmentName, courseId, assignmentId]);

    useEffect(() => {
        if (!assignmentName || !directionsLoaded) return;
        try {
            safeSetItem(`directions_${assignmentName}`, assignmentDirections);
            if (directionsFile && directionsFile.data.length < 2_500_000) safeSetItem(`directionsFile_${assignmentName}`, JSON.stringify(directionsFile));
            else localStorage.removeItem(`directionsFile_${assignmentName}`);
        } catch { /* storage full — keep in memory only */ }
    }, [assignmentDirections, directionsFile, assignmentName, directionsLoaded]);

    const handleDirectionsFile = (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        if (file.type.startsWith("text/")) {
            file.text().then((t) => setAssignmentDirections((prev) => (prev ? prev + "\n\n" : "") + t.slice(0, 20000)));
            return;
        }
        const reader = new FileReader();
        reader.onloadend = () => {
            const data = String(reader.result).split(",")[1] || "";
            setDirectionsFile({ data, mimeType: file.type || "application/pdf", name: file.name });
        };
        reader.readAsDataURL(file);
        e.target.value = "";
    };

    // Vercel refuses request bodies over ~4.5 MB (error 413). Big PDFs (Kami files) can pass that,
    // so: send each student file once, and drop the directions file / key file before failing.
    const fitGradeBody = (payload) => {
        const LIMIT = 4200000;
        const p = { ...payload };
        if (Array.isArray(p.studentFiles) && p.studentFiles.length > 0) p.studentFile = null;
        let body = JSON.stringify(p);
        if (body.length > LIMIT && p.instructionsFile) {
            p.instructionsFile = null;
            p.assignmentInstructions = `${p.assignmentInstructions || ""}\n(The attached directions file was too large to send with this student's work, so it was left out.)`.trim();
            body = JSON.stringify(p);
        }
        if (body.length > LIMIT && p.rubricFile) {
            p.rubricFile = null;
            p.rubric = `${p.rubric || ""}\n(The answer key file was too large to send with this student's work, so it was left out.)`.trim();
            body = JSON.stringify(p);
        }
        if (body.length > LIMIT) {
            throw new Error("This student's file is too large to grade (about 3 MB or more). Open it and grade by hand, or ask the student to turn in a smaller file.");
        }
        return body;
    };

    const directionsPayload = () => ({
        assignmentInstructions: assignmentDirections,
        instructionsFile: directionsFile ? { data: directionsFile.data, mimeType: directionsFile.mimeType } : null,
    });

    // Save rubric/strictness/file/feedback settings when they change
    useEffect(() => {
        if (assignmentName) {
            if (rubric !== "") {
                safeSetItem(`rubric_${assignmentName}`, rubric);
            }
            safeSetItem(`strictness_${assignmentName}`, strictness);
            if (rubricFile) {
                safeSetItem(`rubricFile_${assignmentName}`, JSON.stringify(rubricFile));
            }
            safeSetItem(`bypassMissing_${assignmentName}`, bypassMissingWork);
            safeSetItem(`missingWorkGrade_${assignmentName}`, missingWorkGrade);
            safeSetItem(`applyLatePenalty_${assignmentName}`, applyLatePenalty);
            safeSetItem(`latePenalty_${assignmentName}`, latePenalty);
            safeSetItem(`enableGlobalFloor_${assignmentName}`, enableGlobalFloor);
            safeSetItem(`globalFloor_${assignmentName}`, globalFloor);
        }
        safeSetItem('privacyMode', privacyMode);
        safeSetItem('pref_generateFeedback', String(generateFeedback));
    }, [rubric, strictness, rubricFile, bypassMissingWork, missingWorkGrade, applyLatePenalty, latePenalty, enableGlobalFloor, globalFloor, assignmentName, privacyMode, generateFeedback]);

    // Save trap words per assignment
    const trapWordsLoadedFor = useRef(null);
    useEffect(() => {
        if (!assignmentName) return;
        if (trapWordsLoadedFor.current !== assignmentName) {
            trapWordsLoadedFor.current = assignmentName; // skip the first run so we don't overwrite the saved list
            return;
        }
        safeSetItem(`trapWords_${assignmentName}`, trapWordsInput);
    }, [trapWordsInput, assignmentName]);

    // Save batchResults when they change
    useEffect(() => {
        if (assignmentId && courseId && Object.keys(batchResults).length > 0) {
            safeSetItem(`grades_${courseId}_${assignmentId}`, JSON.stringify(batchResults));
        }
    }, [batchResults, courseId, assignmentId]);

    // Load saved batchResults on mount
    useEffect(() => {
        if (courseId && assignmentId) {
            const savedGrades = localStorage.getItem(`grades_${courseId}_${assignmentId}`);
            if (savedGrades) {
                try {
                    let parsedGrades = JSON.parse(savedGrades);
                    
                    // Retroactively sanitize any old grades that were saved as "90/100" or similar
                    let sanitized = false;
                    for (const [subId, data] of Object.entries(parsedGrades)) {
                        if (data && data.grade) {
                            let rawGrade = String(data.grade);
                            // If it contains non-numeric chars (except dots), sanitize it
                            if (/[^\d.]/.test(rawGrade) && rawGrade !== "Error" && rawGrade !== "N/A" && rawGrade !== "Missing") {
                                let finalGrade = rawGrade;
                                const fracMatch = rawGrade.match(/(\d+(?:\.\d+)?)\s*(?:\/|out of\s*)100|(\d+(?:\.\d+)?)%/i);
                                if (fracMatch) {
                                    finalGrade = fracMatch[1] || fracMatch[2];
                                } else {
                                    const numMatch = rawGrade.match(/\d+(?:\.\d+)?/);
                                    if (numMatch) finalGrade = numMatch[0];
                                }
                                finalGrade = finalGrade.replace(/[^\d.]/g, '').trim();
                                if (finalGrade && finalGrade !== rawGrade) {
                                    parsedGrades[subId].grade = finalGrade;
                                    sanitized = true;
                                }
                            }
                        }
                    }
                    
                    setBatchResults(parsedGrades);
                    
                    // If we found and fixed old dirty grades, re-save to localStorage
                    if (sanitized) {
                        safeSetItem(`grades_${courseId}_${assignmentId}`, JSON.stringify(parsedGrades));
                    }
                } catch (e) {
                    console.error("Failed to parse saved grades", e);
                }
            }
        }
    }, [courseId, assignmentId]);

    // Load PowerSchool Roster Map on mount
    useEffect(() => {
        if (courseId) {
            const savedMap = localStorage.getItem(`roster_map_${courseId}`);
            if (savedMap) {
                try {
                    setRosterMap(JSON.parse(savedMap));
                } catch (e) {
                    console.error("Failed to parse roster map", e);
                }
            }
        }
    }, [courseId]);

    const attachKeyFile = (file) => {
        const reader = new FileReader();
        reader.onloadend = () => setRubricFile({ base64: reader.result, mimeType: file.type, name: file.name || "Pasted answer key.png" });
        reader.readAsDataURL(file);
    };

    // Paste into the Answer Key box: a screenshot/image becomes the attached key; text pastes as usual.
    const handleKeyPaste = (e) => {
        const file = readImageFromClipboard(e);
        if (!file) return;
        e.preventDefault();
        attachKeyFile(file);
    };

    const handleFileChange = (e) => {
        const file = e.target.files[0];
        if (file) {
            const reader = new FileReader();
            reader.onloadend = () => {
                setRubricFile({
                    base64: reader.result,
                    mimeType: file.type,
                    name: file.name
                });
            };
            reader.readAsDataURL(file);
        } else {
            setRubricFile(null);
        }
    };

    // Helper to detect EdPuzzle assignments
    const detectEdpuzzle = (details, subs) => {
        if (!details) return false;
        // 1. Title contains "edpuzzle"
        if (details.title?.toLowerCase().includes("edpuzzle")) return true;
        // 2. Any material has an edpuzzle.com link
        if (details.materials) {
            for (const mat of details.materials) {
                if (mat.link?.url?.includes("edpuzzle.com")) return true;
                if (mat.driveFile?.driveFile?.alternateLink?.includes("edpuzzle.com")) return true;
            }
        }
        // 3. On the grading page: most submissions have assignedGrade or draftGrade but no drive attachments
        if (subs && subs.length > 0) {
            const withGrade = subs.filter(s => s.assignedGrade != null || s.draftGrade != null).length;
            const withAttachments = subs.filter(s => s.assignmentSubmission?.attachments?.length > 0).length;
            if (withGrade >= Math.ceil(subs.length / 2) && withAttachments === 0) return true;
        }
        return false;
    };

    // Helper to record teacher manual grade adjustment as an exemplar for AI learning
    const recordExemplar = (subId, newGrade) => {
        if (!assignmentName || !subId || newGrade === undefined || newGrade === null) return;
        const sub = submissions.find(s => s.id === subId);
        if (!sub) return;
        const cached = submissionCacheRef.current[subId];
        let textSnippet = "";
        if (cached) {
            textSnippet = (cached.data || cached.content || "").substring(0, 400).trim();
        }
        if (!textSnippet || textSnippet.startsWith("Empty document")) return;

        const exemplarKey = `exemplars_${assignmentName.toLowerCase().trim()}`;
        let exemplars = [];
        try {
            const saved = localStorage.getItem(exemplarKey);
            if (saved) exemplars = JSON.parse(saved);
        } catch (e) {}

        exemplars = exemplars.filter(e => e.studentId !== sub.userId);
        exemplars.unshift({
            studentId: sub.userId,
            textSnippet: textSnippet,
            grade: String(newGrade),
            feedback: batchResults[subId]?.feedback || "",
            timestamp: Date.now()
        });
        if (exemplars.length > 8) exemplars = exemplars.slice(0, 8);
        safeSetItem(exemplarKey, JSON.stringify(exemplars));
        setPastExemplars(exemplars);
    };

    // Learned Rules Management Helpers
    const saveLearnedRules = (updated) => {
        setLearnedRules(updated);
        if (assignmentName) {
            const rulesKey = `learned_rules_${assignmentName.toLowerCase().trim()}`;
            safeSetItem(rulesKey, JSON.stringify(updated));
        }
    };

    const handleAddLearnedRule = () => {
        if (!newRuleInput.trim()) return;
        const updated = [...learnedRules, { id: Date.now().toString(), ruleText: newRuleInput.trim(), timestamp: Date.now() }];
        saveLearnedRules(updated);
        setNewRuleInput("");
    };

    const handleDeleteLearnedRule = (idToDelete) => {
        const updated = learnedRules.filter(r => (typeof r === 'string' ? r !== idToDelete : r.id !== idToDelete));
        saveLearnedRules(updated);
    };

    const handleEditLearnedRule = (id, newText) => {
        const updated = learnedRules.map(r => {
            if (typeof r === 'string') return r === id ? newText : r;
            return r.id === id ? { ...r, ruleText: newText } : r;
        });
        saveLearnedRules(updated);
        setEditingRuleId(null);
        setEditingRuleText("");
    };

    // Student Key Selection & Cross-Class Override Logic
    const handleSelectStudentKey = (selectedId) => {
        if (!selectedId) return;
        const masterKeyStorageKey = `master_key_${assignmentName.toLowerCase().trim()}`;
        const existingMasterKey = localStorage.getItem(masterKeyStorageKey);

        if (existingMasterKey && carryKeyToAllClasses) {
            try {
                const parsed = JSON.parse(existingMasterKey);
                if (parsed.studentId !== selectedId) {
                    setPendingKeyStudentId(selectedId);
                    setShowKeyOverrideModal(true);
                    return;
                }
            } catch (e) {}
        }
        confirmAndApplyKey(selectedId);
    };

    const confirmAndApplyKey = (selectedId) => {
        setKeyStudentId(selectedId);
        setShowKeyOverrideModal(false);
        setPendingKeyStudentId("");

        if (assignmentName && selectedId) {
            const keySub = submissions.find(s => s.userId === selectedId);
            const studentName = getMaskedName(keySub, submissions.findIndex(s => s.id === keySub?.id));
            const masterKeyStorageKey = `master_key_${assignmentName.toLowerCase().trim()}`;

            const cachedDoc = submissionCacheRef.current[keySub?.id];
            let keyText = cachedDoc?.data || cachedDoc?.content || "";
            let runtimeRubric = `Use the following student submission as the perfect 100% Answer Key. Every other student must be graded strictly against how well their answers match this master student's answers.\n\nAdditional Instructions from Teacher:\n${rubric}\n\n[MASTER STUDENT TEXT]:\n\n` + keyText;
            let runtimeRubricFile = (cachedDoc?.isBinary && cachedDoc?.data) ? { data: cachedDoc.data, mimeType: cachedDoc.mimeType } : null;

            const masterKeyObj = {
                studentId: selectedId,
                studentName: studentName,
                sourceCourseId: courseId,
                sourceAssignmentId: assignmentId,
                runtimeRubric: runtimeRubric,
                runtimeRubricFile: runtimeRubricFile,
                applyToAllClasses: carryKeyToAllClasses,
                updatedAt: Date.now()
            };

            if (carryKeyToAllClasses) {
                safeSetItem(masterKeyStorageKey, JSON.stringify(masterKeyObj));
                setGlobalKeyActiveBanner(masterKeyObj);
            }
        }
    };

    // AI Grade Rationale & Interactive Feedback Modal Handlers
    const handleOpenExplainModal = async () => {
        if (!selectedSubmission || !aiFeedback) return;
        setShowExplainModal(true);
        setExplainLoading(true);
        setExplainText("");
        setRegradeSuccessMsg("");
        setTeacherRuleInput("");

        try {
            let submissionTextOnly = submissionContent;
            if (multipleBinaries && multipleBinaries.length > 0) {
                submissionTextOnly = submissionContent ? submissionContent + "\n\nSee attached files." : "See attached student files.";
            } else if (submissionIsBinary && submissionContent) {
                submissionTextOnly = "See attached student file.";
            }

            const studentName = getMaskedName(selectedSubmission, submissions.findIndex(s => s.id === selectedSubmission.id));

            const res = await fetch('/api/grade/explain', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    submissionText: submissionTextOnly,
                    rubric: rubric,
                    assignedGrade: aiFeedback.grade,
                    feedback: aiFeedback.feedback,
                    studentName: studentName,
                    studentNotes: studentNotes,
                    maxPoints: assignmentInfo?.maxPoints || 100,
                    learnedRules: learnedRules
                })
            });

            const data = await res.json();
            if (res.ok && data.explanation) {
                setExplainText(data.explanation);
            } else {
                setExplainText("Could not generate AI explanation. " + (data.error || ""));
            }
        } catch (e) {
            console.error("Explain grade error:", e);
            setExplainText("An error occurred while asking the AI to explain this grade.");
        } finally {
            setExplainLoading(false);
        }
    };

    const handleSaveRuleAndRegrade = async () => {
        if (!teacherRuleInput.trim() || !selectedSubmission) return;
        setSavingRuleAndRegrading(true);
        setRegradeSuccessMsg("");

        try {
            const newRuleText = teacherRuleInput.trim();
            const updatedRules = [...learnedRules, { id: Date.now().toString(), ruleText: newRuleText, timestamp: Date.now() }];
            saveLearnedRules(updatedRules);

            // Re-grade the current student immediately
            let inlineDataContent = null;
            let inlineDataFilesForAI = [];
            let submissionTextOnly = submissionContent;

            if (multipleBinaries && multipleBinaries.length > 0) {
                submissionTextOnly = submissionContent ? submissionContent + "\n\nSee attached files." : "See attached student files.";
                inlineDataFilesForAI = multipleBinaries.map(mb => ({ data: mb.data, mimeType: mb.mimeType }));
            } else if (submissionIsBinary && submissionContent) {
                submissionTextOnly = "See attached student file.";
                inlineDataContent = { data: submissionContent, mimeType: submissionMime };
            }

            let runtimeRubric = rubric;
            let runtimeRubricFile = rubricFile ? { data: rubricFile.base64.split(",")[1], mimeType: rubricFile.mimeType } : null;

            if (useStudentAsKey && keyStudentId) {
                if (masterKeyCacheRef.current[keyStudentId]) {
                    runtimeRubric = masterKeyCacheRef.current[keyStudentId].runtimeRubric;
                    runtimeRubricFile = masterKeyCacheRef.current[keyStudentId].runtimeRubricFile;
                }
            }

            const res = await fetch('/api/grade', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: fitGradeBody({
                    rubric: runtimeRubric,
                    strictness: strictness,
                    submissionText: submissionTextOnly,
                    studentId: selectedSubmission.userId,
                    studentNotes: studentNotes,
                    studentFile: inlineDataContent,
                    studentFiles: inlineDataFilesForAI,
                    rubricFile: runtimeRubricFile,
                    generateFeedback: generateFeedback,
                    maxPoints: assignmentInfo?.maxPoints || 100,
                    pastExemplars: pastExemplars,
                    learnedRules: updatedRules,
                    ...directionsPayload()
                })
            });

            const data = await res.json();
            if (!res.ok) throw new Error(data.error || "Re-grading failed.");

            let rawGrade = String(data.grade || "N/A");
            let finalGradeCalculated = rawGrade.replace(/[^\d.]/g, '').trim() || rawGrade;

            const newResultObj = applyTrapPenalty({
                grade: finalGradeCalculated,
                feedback: data.feedback || "Re-graded after rule update.",
                confidence: data.confidence || "high"
            }, trapHitsFor(selectedSubmission.id));

            setAiFeedback(newResultObj);
            setBatchResults(prev => ({
                ...prev,
                [selectedSubmission.id]: newResultObj
            }));

            setRegradeSuccessMsg(`Grade updated to ${finalGradeCalculated}/${assignmentInfo?.maxPoints || 100}! Rule learned across all classes.`);
            setTeacherRuleInput("");

            // Re-fetch explanation for updated grade
            const studentName = getMaskedName(selectedSubmission, submissions.findIndex(s => s.id === selectedSubmission.id));
            const explainRes = await fetch('/api/grade/explain', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    submissionText: submissionTextOnly,
                    rubric: runtimeRubric,
                    assignedGrade: finalGradeCalculated,
                    feedback: newResultObj.feedback,
                    studentName: studentName,
                    studentNotes: studentNotes,
                    maxPoints: assignmentInfo?.maxPoints || 100,
                    learnedRules: updatedRules
                })
            });
            const explainData = await explainRes.json();
            if (explainRes.ok && explainData.explanation) {
                setExplainText(explainData.explanation);
            }
        } catch (err) {
            console.error("Rule save & regrade error:", err);
            alert("Failed to re-grade student: " + err.message);
        } finally {
            setSavingRuleAndRegrading(false);
        }
    };

    // EdPuzzle: Import grades directly from Classroom's assignedGrade / draftGrade field
    const handleImportClassroomGrades = () => {
        if (submissions.length === 0) return;
        setImportingGrades(true);
        const results = {};
        let count = 0;
        const maxPts = parseFloat(assignmentInfo?.maxPoints);
        submissions.forEach(sub => {
            const effectiveGrade = sub.assignedGrade ?? sub.draftGrade;
            if (effectiveGrade != null && effectiveGrade !== undefined) {
                const rawVal = parseFloat(effectiveGrade);
                let finalGradeStr = String(effectiveGrade);
                if (!isNaN(rawVal) && !isNaN(maxPts) && maxPts > 0 && maxPts !== 100) {
                    finalGradeStr = Math.round((rawVal / maxPts) * 100).toString();
                }
                results[sub.id] = {
                    grade: finalGradeStr,
                    feedback: maxPts && maxPts !== 100 && !isNaN(rawVal)
                        ? `Grade imported from Google Classroom (${rawVal}/${maxPts} converted to ${finalGradeStr}%). No AI grading was run.`
                        : "Grade imported from Google Classroom (EdPuzzle or external tool). No AI grading was run."
                };
                count++;
            } else {
                results[sub.id] = {
                    grade: "0",
                    feedback: "No grade found in Google Classroom. Student likely did not complete the EdPuzzle activity."
                };
            }
        });
        setBatchResults(prev => ({ ...prev, ...results }));
        safeSetItem(`grades_${courseId}_${assignmentId}`, JSON.stringify({ ...batchResults, ...results }));
        setImportedCount(count);
        // Show the first student's result immediately
        if (selectedSubmission && results[selectedSubmission.id]) {
            setAiFeedback(results[selectedSubmission.id]);
        }
        setImportingGrades(false);
    };

    // Helper to detect Google Forms
    const detectGoogleForm = (details) => {
        if (!details) return false;
        if (details.materials) {
            for (const mat of details.materials) {
                if (mat.link?.url?.includes("docs.google.com/forms")) return true;
                if (mat.form?.formUrl) return true;
                if (mat.driveFile?.driveFile?.alternateLink?.includes("docs.google.com/forms")) return true;
            }
        }
        return false;
    };

    const hasFetchedSubmissionsRef = useRef(false);
    const accessToken = session?.accessToken;

    useEffect(() => {
        if (accessToken && courseId && assignmentId) {
            // Only set full loading screen if we have no submissions loaded yet
            if (submissions.length === 0) {
                setLoading(true);
            }
            fetch(`/api/courses/${courseId}/assignments/${assignmentId}/submissions`)
                .then((res) => res.json())
                .then((data) => {
                    if (data.error) throw new Error(data.error);
                    const subs = data.submissions || [];
                    setSubmissions(subs);
                    if (data.assignmentDetails) {
                        setAssignmentName(data.assignmentDetails.title || "");
                        setAssignmentInfo(data.assignmentDetails);
                        if (data.assignmentDetails.courseName) {
                            setCourseName(data.assignmentDetails.courseName);
                        }
                        // Auto-detect or restore EdPuzzle mode
                        const savedFlag = localStorage.getItem(`edpuzzle_${courseId}_${assignmentId}`);
                        if (savedFlag === "true" || savedFlag === "false") {
                            setIsEdpuzzleMode(savedFlag === "true");
                        } else if (detectEdpuzzle(data.assignmentDetails, subs)) {
                            setIsEdpuzzleMode(true);
                            safeSetItem(`edpuzzle_${courseId}_${assignmentId}`, "true");
                        }
                    }
                    if (subs.length > 0) {
                        setSelectedSubmission(currentSub => {
                            if (currentSub?.id && subs.some(s => s.id === currentSub.id)) {
                                return currentSub;
                            }
                            const savedStudentId = localStorage.getItem(`last_student_${courseId}_${assignmentId}`);
                            const restoredSub = subs.find(s => s.id === savedStudentId || s.userId === savedStudentId);
                            const targetSub = restoredSub || subs[0];

                            const savedNotes = localStorage.getItem(`student_notes_${targetSub.userId}`);
                            setStudentNotes(savedNotes || "");
                            const savedFloor = localStorage.getItem(`student_floor_${targetSub.userId}`);
                            setStudentGradeFloor(savedFloor || "");

                            return targetSub;
                        });
                    }
                    setError(null);
                })
                .catch((err) => {
                    console.error(err);
                    if (submissions.length === 0) {
                        setError("Could not load student submissions.");
                    }
                })
                .finally(() => {
                    setLoading(false);
                });
        }
    }, [accessToken, courseId, assignmentId]);

    // Fetch the actual Google Doc content when a student is selected (checking in-memory cache first)
    useEffect(() => {
        if (session?.accessToken && courseId && assignmentId && selectedSubmission) {
            setContentLoading(true);
            setSubmissionContent("");

            // Check cache first to save API roundtrips
            if (submissionCacheRef.current[selectedSubmission.id]) {
                const cached = submissionCacheRef.current[selectedSubmission.id];
                if (cached.data) {
                    setSubmissionContent(cached.data);
                    setSubmissionMime(cached.mimeType);
                    setSubmissionIsBinary(cached.isBinary);
                    setMultipleBinaries(cached.multipleBinaries || []);
                    if (cached.nativeGrade) {
                        setSelectedSubmission(prev => ({ ...prev, nativeGrade: cached.nativeGrade }));
                    }
                    setMixedFormMeta(cached.mixedFormMeta || null);
                } else {
                    setSubmissionContent(cached.content || "Empty document or non-text attachment.");
                    setSubmissionIsBinary(false);
                    setSubmissionMime("text/plain");
                    setMultipleBinaries([]);
                    if (cached.nativeGrade) {
                        setSelectedSubmission(prev => ({ ...prev, nativeGrade: cached.nativeGrade }));
                    }
                    setMixedFormMeta(cached.mixedFormMeta || null);
                }
                setContentLoading(false);
                return;
            }

            fetch(`/api/courses/${courseId}/assignments/${assignmentId}/submissions/${selectedSubmission.id}`)
                .then((res) => {
                    if (res.status === 401) {
                        throw new Error("Google API token expired. Please log out and log back in to renew your session.");
                    }
                    if (res.status === 403) {
                        throw new Error("Google Drive access denied. Please log out and log back in to grant permission.");
                    }
                    if (!res.ok) throw new Error("Failed to load document content.");
                    return res.json();
                })
                .then((data) => {
                    submissionCacheRef.current[selectedSubmission.id] = data; // Cache in memory
                    runSimilarityCheck(submissions); // refresh Integrity Check flags (milliseconds)
                    if (data.data) {
                        setSubmissionContent(data.data);
                        setSubmissionMime(data.mimeType);
                        setSubmissionIsBinary(data.isBinary);
                        setMultipleBinaries(data.multipleBinaries || []);
                        if (data.nativeGrade) {
                            setSelectedSubmission(prev => ({ ...prev, nativeGrade: data.nativeGrade }));
                        }
                        setMixedFormMeta(data.mixedFormMeta || null);
                    } else {
                        // Fallback handling if an old API response accidentally slips in
                        setSubmissionContent(data.content || "Empty document or non-text attachment.");
                        setSubmissionIsBinary(false);
                        setSubmissionMime("text/plain");
                        setMultipleBinaries([]);
                        if (data.nativeGrade) {
                            setSelectedSubmission(prev => ({ ...prev, nativeGrade: data.nativeGrade }));
                        }
                        setMixedFormMeta(data.mixedFormMeta || null);
                    }

                    // Clear major error if this succeeds (in case they just logged back in)
                    if (error?.includes("Google Drive access")) setError(null);
                })
                .catch((err) => {
                    console.error(err);
                    setSubmissionContent("Error loading content. Ask the student to ensure it is a Google Doc.");
                })
                .finally(() => {
                    setContentLoading(false);
                });
        }
    }, [session, courseId, assignmentId, selectedSubmission]);

    const handleGradeWithAI = async () => {
        if (!selectedSubmission) return;
        setGrading(true);
        setAiFeedback(null);

        try {
            let inlineDataContent = null;
            let inlineDataFilesForAI = [];
            let submissionTextOnly = submissionContent;

            if (multipleBinaries && multipleBinaries.length > 0) {
                 submissionTextOnly = submissionContent ? submissionContent + "\n\nSee attached files." : "See attached student files.";
                 inlineDataFilesForAI = multipleBinaries.map(mb => ({ data: mb.data, mimeType: mb.mimeType }));
            } else if (submissionIsBinary && submissionContent && !submissionContent.startsWith("See attached")) {
                submissionTextOnly = "See attached student file.";
                inlineDataContent = {
                    data: submissionContent,
                    mimeType: submissionMime
                };
            }

            // Phase 8: Hardcode Missing Work Logic
            const isFormSubmission = submissionTextOnly && submissionTextOnly.includes("Google Form Responses for:");
            const isFormError = submissionTextOnly && (
                submissionTextOnly.startsWith("Error:") || 
                submissionTextOnly.startsWith("Fatal Error:") || 
                submissionTextOnly.startsWith("No Supported Attachments Found") || 
                submissionTextOnly.startsWith("No responses found")
            );

            const isUnmatchedForm = submissionTextOnly && submissionTextOnly.startsWith("Unmatched Form:");

            const isTextEmpty = !submissionTextOnly ||
                submissionTextOnly === "Empty document or non-text attachment." ||
                submissionTextOnly.includes("No attachments found") ||
                submissionTextOnly.includes("none of them are Google Drive files") ||
                isUnmatchedForm ||
                submissionTextOnly.trim().length === 0;

            if (isFormError) {
                setAiFeedback({ grade: "Error", feedback: submissionTextOnly });
                setBatchResults(prev => ({
                    ...prev,
                    [selectedSubmission.id]: { grade: "Error", feedback: submissionTextOnly }
                }));
                setGrading(false);
                return;
            }

            if (isTextEmpty && !inlineDataContent) {
                let mockGrade = "50";
                let mockFeedback = "Missing assignment. No file or text was submitted.";

                if (bypassMissingWork) {
                    mockGrade = missingWorkGrade || "0";
                } else {
                    mockGrade = /\b0\b/.test(studentNotes) || /\bzero\b/i.test(studentNotes) ? "0" : "50";
                }

                if (!bypassMissingWork) {
                    // Clamp Grade Floor for mockGrade
                    const floorVal = parseFloat(studentGradeFloor);
                    let returnedVal = parseFloat(mockGrade);
                    if (!isNaN(floorVal)) {
                        if (!isNaN(returnedVal) && returnedVal < floorVal) mockGrade = floorVal.toString();
                    } else if (enableGlobalFloor && globalFloor) {
                        const globalVal = parseFloat(globalFloor);
                        if (!isNaN(globalVal) && !isNaN(returnedVal) && returnedVal < globalVal) mockGrade = globalVal.toString();
                    }
                }

                setAiFeedback({ grade: mockGrade, feedback: mockFeedback });
                setBatchResults(prev => ({
                    ...prev,
                    [selectedSubmission.id]: { grade: mockGrade, feedback: mockFeedback }
                }));
                setGrading(false);
                return; // Stop here, no API call
            }
            
            // Phase 10: Auto-Apply Native Grades (Google Forms)
            // If the document extractor yielded a valid nativeGrade (meaning a 100% strictly auto-graded form),
            // ALWAYS force it and skip AI regardless of rubric. We do not want the AI hallucinating grades
            // for multiple choice tests just because the teacher left a default rubric selected.
            if (selectedSubmission.nativeGrade != null) {
                 let finalNativeGrade = selectedSubmission.nativeGrade;
                 let feedback = "Grade automatically imported from Google Forms native score. No AI analysis was run.";
                 
                 // Penalty logic
                 const isLate = selectedSubmission.late || selectedSubmission.assignmentSubmission?.late;
                 if (isLate && applyLatePenalty) {
                     const penaltyVal = parseFloat(latePenalty);
                     const originalVal = parseFloat(finalNativeGrade);
                     if (!isNaN(penaltyVal) && !isNaN(originalVal)) {
                         finalNativeGrade = Math.max(0, originalVal - penaltyVal).toString();
                     }
                 }
                 
                 // Clamp Floor logic
                 const floorVal = parseFloat(studentGradeFloor);
                 let returnedVal = parseFloat(finalNativeGrade);
                 if (!isNaN(floorVal)) {
                     if (!isNaN(returnedVal) && returnedVal < floorVal) {
                         finalNativeGrade = floorVal.toString();
                         returnedVal = parseFloat(finalNativeGrade);
                     }
                 } else if (enableGlobalFloor && globalFloor) {
                     const globalVal = parseFloat(globalFloor);
                     if (!isNaN(globalVal) && !isNaN(returnedVal) && returnedVal < globalVal) {
                         finalNativeGrade = globalVal.toString();
                         returnedVal = parseFloat(finalNativeGrade);
                     }
                 }
                 
                 setAiFeedback({ grade: finalNativeGrade, feedback });
                 setBatchResults(prev => ({
                     ...prev,
                     [selectedSubmission.id]: { grade: finalNativeGrade, feedback }
                 }));
                 setGrading(false);
                 return;
            }

            let runtimeRubric = rubric;
            let runtimeRubricFile = rubricFile ? { data: rubricFile.base64.split(",")[1], mimeType: rubricFile.mimeType } : null;

            if (useStudentAsKey && keyStudentId) {
                if (masterKeyCacheRef.current[keyStudentId]) {
                    runtimeRubric = masterKeyCacheRef.current[keyStudentId].runtimeRubric;
                    runtimeRubricFile = masterKeyCacheRef.current[keyStudentId].runtimeRubricFile;
                } else {
                    const keySub = submissions.find(s => s.userId === keyStudentId);
                    if (keySub) {
                        try {
                            let docData = submissionCacheRef.current[keySub.id];
                            if (!docData) {
                                const keyRes = await fetch(`/api/courses/${courseId}/assignments/${assignmentId}/submissions/${keySub.id}`);
                                docData = await keyRes.json();
                                submissionCacheRef.current[keySub.id] = docData;
                            }
                            let keyText = "";
                            if (docData.data) keyText = docData.data;
                            else if (docData.content) keyText = docData.content;
                            if (keyText) {
                                runtimeRubric = `Use the following student submission as the perfect 100% Answer Key. Every other student must be graded strictly against how well their answers match this master student's answers.\n\nAdditional Instructions from Teacher:\n${rubric}\n\n[MASTER STUDENT TEXT]:\n\n` + keyText;
                                runtimeRubricFile = null;
                                if (docData.isBinary && docData.data) {
                                    runtimeRubricFile = { data: docData.data, mimeType: docData.mimeType };
                                }
                                masterKeyCacheRef.current[keyStudentId] = { runtimeRubric, runtimeRubricFile };
                            }
                        } catch (e) {
                            console.error("Failed to fetch student key", e);
                        }
                    }
                }
            }

            const res = await fetch('/api/grade', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: fitGradeBody({
                    rubric: runtimeRubric,
                    strictness: strictness,
                    submissionText: submissionTextOnly, // Use the real text now or the placeholder if binary
                    studentId: selectedSubmission.userId,
                    studentNotes: studentNotes,
                    studentFile: inlineDataContent,
                    studentFiles: inlineDataFilesForAI,
                    rubricFile: runtimeRubricFile,
                    generateFeedback: generateFeedback,
                    maxPoints: assignmentInfo?.maxPoints || 100,
                    pastExemplars: pastExemplars,
                    learnedRules: learnedRules,
                    ...directionsPayload()
                })
            });

            const data = await res.json();

            if (!res.ok) throw new Error(data.error || "Failed to generate AI grade.");

            // Late Penalty
            // Extract just the numerical value from the AI response (e.g., "A- (85/100)" -> "85")
            let rawGrade = String(data.grade || "N/A");
            let finalGradeCalculated = rawGrade;
            
            let percentMatch = rawGrade.match(/(\d+(?:\.\d+)?)%/);
            if (percentMatch) {
                finalGradeCalculated = percentMatch[1];
            } else {
                let numMatch = rawGrade.match(/\d+(?:\.\d+)?/);
                if (numMatch) {
                    finalGradeCalculated = numMatch[0];
                }
            }
            
            // Ensure no trailing spaces or non-numeric characters survived
            finalGradeCalculated = finalGradeCalculated.replace(/[^\d.]/g, '').trim();
            if (!finalGradeCalculated) finalGradeCalculated = "N/A";

            // Mixed-format Google Form: AI returned raw essay score — calculate final %
            if (mixedFormMeta && finalGradeCalculated !== "N/A" && !isNaN(parseFloat(finalGradeCalculated))) {
                const essayRaw = parseFloat(finalGradeCalculated);
                const combined = mixedFormMeta.earnedAutoPoints + essayRaw;
                finalGradeCalculated = Math.min(100, Math.round((combined / mixedFormMeta.totalMaxPoints) * 100)).toString();
            }

            const isLate = selectedSubmission.late || selectedSubmission.assignmentSubmission?.late;
            if (isLate && applyLatePenalty) {
                const penaltyVal = parseFloat(latePenalty);
                const originalVal = parseFloat(finalGradeCalculated);
                if (!isNaN(penaltyVal) && !isNaN(originalVal)) {
                    finalGradeCalculated = Math.max(0, originalVal - penaltyVal).toString();
                }
            }

            // Clamp Grade Floor
            const floorVal = parseFloat(studentGradeFloor);
            let returnedVal = parseFloat(finalGradeCalculated);
            if (!isNaN(floorVal)) {
                if (!isNaN(returnedVal) && returnedVal < floorVal) {
                    finalGradeCalculated = floorVal.toString();
                    returnedVal = parseFloat(finalGradeCalculated);
                }
            } else if (enableGlobalFloor && globalFloor) {
                const globalVal = parseFloat(globalFloor);
                if (!isNaN(globalVal) && !isNaN(returnedVal) && returnedVal < globalVal) {
                    finalGradeCalculated = globalVal.toString();
                    returnedVal = parseFloat(finalGradeCalculated);
                }
            }

            const singleResult = applyTrapPenalty({
                grade: finalGradeCalculated,
                feedback: data.feedback || "No feedback returned.",
                confidence: data.confidence || "high"
            }, trapHitsFor(selectedSubmission.id));
            setAiFeedback(singleResult);
            setBatchResults(prev => {
                const { originalGrade, trapWords: _tw, ...rest } = prev[selectedSubmission.id] || {};
                return { ...prev, [selectedSubmission.id]: { ...rest, ...singleResult } };
            });
        } catch (err) {
            console.error("AI Grading Error:", err);
            setError(err.message || "An error occurred while calling the AI. Did you add the GEMINI_API_KEY to your .env.local?");
        } finally {
            setGrading(false);
        }
    };

    const handleRosterUpload = (e) => {
        const file = e.target.files[0];
        if (!file) return;

        Papa.parse(file, {
            complete: (results) => {
                const data = results.data;
                if (data.length < 9) {
                    setRosterSetupError("Invalid PowerSchool format. Provide the full template.");
                    return;
                }

                try {
                    // Extract headers
                    const teacherName = data[0][1];
                    const className = data[1][1];

                    // Extract Roster
                    // PowerSchool usually has "Student Num,Student Name,Score" on row 8 (index 7)
                    // Data rows start at index 8
                    const map = {};
                    for (let i = 8; i < data.length; i++) {
                        const row = data[i];
                        if (row.length >= 2 && row[0] && row[1]) {
                            const studentNum = row[0].trim();
                            const studentName = row[1].trim(); // "LastName, FirstName"
                            map[studentName] = studentNum;
                        }
                    }

                    const mapObject = {
                        teacherName,
                        className,
                        students: map
                    };

                    setRosterMap(mapObject);
                    safeSetItem(`roster_map_${courseId}`, JSON.stringify(mapObject));
                    setShowRosterModal(false);
                    setRosterSetupError("");

                } catch (err) {
                    setRosterSetupError("Failed to parse the PowerSchool template.");
                }
            },
            error: () => {
                setRosterSetupError("Error reading the CSV file.");
            }
        });
    };

    // Direct Response CSV Importers & AI Rubric Generator
    const handleFormsCsvUpload = (e) => {
        const file = e.target.files[0];
        if (!file) return;

        Papa.parse(file, {
            skipEmptyLines: true,
            complete: (results) => {
                const data = results.data;
                if (!data || data.length < 2) {
                    setFormsCsvError("Invalid CSV format or empty data.");
                    return;
                }

                let matchedCount = 0;
                submissions.forEach(sub => {
                    const studentEmail = sub.studentProfile?.emailAddress;
                    const studentName = sub.studentProfile?.name?.fullName;

                    const parseRes = parseGoogleFormCSV(data, studentEmail, studentName, assignmentInfo?.maxPoints);
                    if (parseRes && parseRes.content && !parseRes.content.startsWith("Unmatched Form CSV")) {
                        matchedCount++;
                        submissionCacheRef.current[sub.id] = parseRes;
                        if (parseRes.nativeGrade) {
                            sub.nativeGrade = parseRes.nativeGrade;
                        }
                    }
                });

                if (matchedCount === 0) {
                    setFormsCsvError("Could not match student names/emails in this CSV to your Classroom roster. Verify header columns include 'Email Address' or 'Student Name'.");
                    return;
                }

                runSimilarityCheck();
                setShowFormsCsvModal(false);
                setFormsCsvError("");

                if (selectedSubmission && submissionCacheRef.current[selectedSubmission.id]) {
                    const cached = submissionCacheRef.current[selectedSubmission.id];
                    setSubmissionContent(cached.content);
                    if (cached.nativeGrade) {
                        setSelectedSubmission(prev => ({ ...prev, nativeGrade: cached.nativeGrade }));
                    }
                }
            },
            error: () => {
                setFormsCsvError("Error reading the CSV file.");
            }
        });
    };

    const handleEdpuzzleCsvUpload = (e) => {
        const file = e.target.files[0];
        if (!file) return;

        Papa.parse(file, {
            skipEmptyLines: true,
            complete: (results) => {
                const data = results.data;
                if (!data || data.length < 2) {
                    setEdpuzzleCsvError("Invalid Edpuzzle CSV file or empty data.");
                    return;
                }

                const headers = data[0].map(h => String(h || "").trim().toLowerCase());
                let nameIdx = headers.findIndex(h => h.includes("name") || h.includes("student"));
                let emailIdx = headers.findIndex(h => h.includes("email"));
                let gradeIdx = headers.findIndex(h => h.includes("grade") || h.includes("score") || h.includes("%") || h.includes("result"));

                if (gradeIdx === -1) gradeIdx = headers.findIndex(h => h.includes("total") || h.includes("final"));

                const newResults = {};
                let count = 0;

                submissions.forEach(sub => {
                    const subEmail = sub.studentProfile?.emailAddress?.toLowerCase().trim();
                    const subName = sub.studentProfile?.name?.fullName?.toLowerCase().trim();

                    const matchedRow = data.slice(1).find(row => {
                        if (emailIdx !== -1 && row[emailIdx] && subEmail) {
                            if (String(row[emailIdx]).toLowerCase().trim() === subEmail) return true;
                        }
                        if (nameIdx !== -1 && row[nameIdx] && subName) {
                            const rowName = String(row[nameIdx]).toLowerCase().trim();
                            if (rowName.includes(subName) || subName.includes(rowName)) return true;
                        }
                        return false;
                    });

                    if (matchedRow && gradeIdx !== -1 && matchedRow[gradeIdx] !== undefined) {
                        const rawGrade = String(matchedRow[gradeIdx]).replace(/[^\d.]/g, '').trim();
                        if (rawGrade) {
                            newResults[sub.id] = {
                                grade: rawGrade,
                                feedback: "Grade imported directly from Edpuzzle CSV gradebook."
                            };
                            count++;
                        }
                    }
                });

                if (count === 0) {
                    setEdpuzzleCsvError("Could not match student grades from this Edpuzzle CSV to your Classroom roster.");
                    return;
                }

                setBatchResults(prev => ({ ...prev, ...newResults }));
                safeSetItem(`grades_${courseId}_${assignmentId}`, JSON.stringify({ ...batchResults, ...newResults }));
                setImportedCount(count);
                setShowEdpuzzleCsvModal(false);
                setEdpuzzleCsvError("");

                if (selectedSubmission && newResults[selectedSubmission.id]) {
                    setAiFeedback(newResults[selectedSubmission.id]);
                }
            },
            error: () => {
                setEdpuzzleCsvError("Failed to parse Edpuzzle CSV.");
            }
        });
    };

    const saveRubricToHistory = (name, text, points) => {
        if (!name || !text || text.trim().length < 10) return;
        try {
            const stored = localStorage.getItem('smartgrader_past_rubrics');
            let history = stored ? JSON.parse(stored) : [];
            history = history.filter(item => item.assignmentName !== name);
            history.unshift({
                assignmentName: name,
                rubricText: text.trim(),
                maxPoints: points || 100,
                updatedAt: new Date().toISOString()
            });
            safeSetItem('smartgrader_past_rubrics', JSON.stringify(history.slice(0, 25)));
        } catch (e) {
            console.error("Failed to save rubric history", e);
        }
    };

    const handleGenerateRubric = async () => {
        if (!assignmentName) return;
        setGeneratingRubric(true);
        try {
            const prompt = `Generate a clear, 4-category grading rubric for a school assignment titled "${assignmentName}". Points possible: ${assignmentInfo?.maxPoints || 100}. Format as bullet points for each criteria band.${assignmentDirections ? `\n\nBase the rubric on these assignment directions given to students:\n${assignmentDirections.slice(0, 8000)}` : ""}`;
            const res = await fetch('/api/grade', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    rubric: "Generate rubric",
                    strictness: 5,
                    submissionText: prompt,
                    maxPoints: assignmentInfo?.maxPoints || 100
                })
            });
            const data = await res.json();
            if (data.feedback) {
                setRubric(data.feedback);
                saveRubricToHistory(assignmentName, data.feedback, assignmentInfo?.maxPoints || 100);
            }
        } catch (e) {
            console.error("Failed to generate rubric", e);
        } finally {
            setGeneratingRubric(false);
        }
    };

    const handleSmartGuessRubric = async () => {
        if (!assignmentName) return;
        setSmartGuessingRubric(true);
        try {
            let pastRubrics = [];
            try {
                const stored = localStorage.getItem('smartgrader_past_rubrics');
                if (stored) pastRubrics = JSON.parse(stored);
            } catch (e) {
                console.error("Error reading past rubrics from localStorage", e);
            }

            const res = await fetch('/api/grade/smart-rubric', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    assignmentName,
                    maxPoints: assignmentInfo?.maxPoints || 100,
                    courseName,
                    pastRubrics
                })
            });

            const data = await res.json();
            if (data.rubric) {
                setRubric(data.rubric);
                saveRubricToHistory(assignmentName, data.rubric, assignmentInfo?.maxPoints || 100);
            }
        } catch (e) {
            console.error("Failed to smart guess rubric", e);
        } finally {
            setSmartGuessingRubric(false);
        }
    };

    const handleExportCSV = () => {
        if (submissions.length === 0) return;

        // If no map, open Roster Interceptor
        if (!rosterMap || !rosterMap.students) {
            setShowRosterModal(true);
            return;
        }

        // Built as plain text and downloaded as a file (Blob). The old data: URL cut the file off
        // at any "#" in the assignment name (e.g. "PBL Summative #2"), so no scores came out.
        let csvContent = "";
        const csvCell = (v) => { const t = String(v ?? ""); return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
        const skipped = [];
        let exported = 0;

        // 1. Build PowerSchool Header
        const dueDate = assignmentInfo?.dueDate ? `${assignmentInfo.dueDate.year}-${String(assignmentInfo.dueDate.month).padStart(2, '0')}-${String(assignmentInfo.dueDate.day).padStart(2, '0')}` : "";
        const maxPoints = assignmentInfo?.maxPoints ? `${assignmentInfo.maxPoints}.0` : "100.0";

        // PowerSchool requires exactly this structure with exact precision
        csvContent += `Teacher Name:,${csvCell(rosterMap.teacherName)},\n`;
        csvContent += `Class:,${csvCell(rosterMap.className)},\n`;
        csvContent += `Assignment Name:,${csvCell(assignmentName)},\n`;
        csvContent += `Due Date:,${dueDate},\n`;
        csvContent += `Points Possible:,${maxPoints},\n`;
        csvContent += `Extra Points:,0.0,\n`;
        csvContent += `Score Type:,POINTS,\n`;
        csvContent += `Student Num,Student Name,Score\n`;

        // 2. Build Student Rows
        const rosterNames = Object.keys(rosterMap.students);

        submissions.forEach(sub => {
            const result = batchResults[sub.id];
            if (!result || result.grade === "Not Graded" || result.grade === "Error" || result.grade === "Failed" || result.grade === "N/A") return;

            // Generate "LastName, FirstName" string from Google Classroom
            const gn = sub.studentProfile?.name?.givenName || "";
            const fn = sub.studentProfile?.name?.familyName || "";
            const googleConstructedName = `${fn}, ${gn}`;

            // Find best fuzzy match in our Roster Map
            let studentNum = "";
            let matchedName = "";

            if (rosterNames.length > 0) {
                const matchResult = stringSimilarity.findBestMatch(googleConstructedName, rosterNames);
                if (matchResult.bestMatch.rating > 0.6) {
                    matchedName = matchResult.bestMatch.target;
                    studentNum = rosterMap.students[matchedName];
                }
            }

            // Only export if we matched them to a PowerSchool Student Num
            const draftGrade = parseFloat(result.grade);
            if (studentNum && matchedName && !isNaN(draftGrade)) {
                csvContent += `${studentNum},${csvCell(matchedName)},${draftGrade}\n`;
                exported++;
            } else {
                skipped.push(`${gn} ${fn}`.trim() + (isNaN(draftGrade) ? " (no number grade)" : " (not found in PowerSchool roster)"));
            }
        });

        const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = `${(assignmentName || 'Grading_Results').replace(/[\\/:*?"<>|#]+/g, "-")}_PowerSchool.csv`;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        setTimeout(() => URL.revokeObjectURL(url), 2000);

        if (exported === 0) {
            alert("No grades were exported. None of the graded students matched the PowerSchool roster saved for this class. Click \"Reset Gradebook Roster\" and upload this class's PowerSchool template again.");
        } else if (skipped.length) {
            alert(`Exported ${exported} grades.\n\nNot in the file (${skipped.length}):\n${skipped.join("\n")}`);
        }
    };

    const handleRegradeAll = async () => {
        const confirmed = window.confirm(
            "Are you sure you want to regrade this assignment?\n\nThis will completely erase all existing drafted grades and feedback, and generate brand new evaluations for the entire class."
        );
        if (!confirmed) return;

        // Clear local storage and state
        setBatchResults({});
        localStorage.removeItem(`grades_${courseId}_${assignmentId}`);
        setAiFeedback(null);

        // We can't rely on the synchronous batchResults clear inside handleGradeAll, 
        // because setState is asynchronous. 
        // We'll pass an explicit "forceRegrade" flag to avoid the skip check.
        setTimeout(() => {
            handleGradeAll(true); // Pass a boolean flag
        }, 100);
    };

    const handleGradeAll = async (forceRegrade = false) => {
        if (submissions.length === 0) return;
        setBatchGrading(true);
        setBatchProgress({ current: 0, total: submissions.length });
        setError(null);

        let baselineRubric = rubric;
        let baselineRubricFile = rubricFile ? { data: rubricFile.base64.split(",")[1], mimeType: rubricFile.mimeType } : null;

        if (useStudentAsKey && keyStudentId) {
            if (masterKeyCacheRef.current[keyStudentId]) {
                baselineRubric = masterKeyCacheRef.current[keyStudentId].runtimeRubric;
                baselineRubricFile = masterKeyCacheRef.current[keyStudentId].runtimeRubricFile;
            } else {
                const keySub = submissions.find(s => s.userId === keyStudentId);
                if (keySub) {
                    try {
                        let docData = submissionCacheRef.current[keySub.id];
                        if (!docData) {
                            const keyRes = await fetch(`/api/courses/${courseId}/assignments/${assignmentId}/submissions/${keySub.id}`);
                            docData = await keyRes.json();
                            submissionCacheRef.current[keySub.id] = docData;
                        }
                        let keyText = "";
                        if (docData.isBinary) {
                            keyText = (docData.data && !String(docData.data).startsWith("See attached")) ? docData.data + "\n\nSee attached master student file." : "See attached master student file.";
                        } else if (docData.data) {
                            keyText = docData.data;
                        } else if (docData.content) {
                            keyText = docData.content;
                        }
                        if (keyText) {
                            baselineRubric = `Use the following student submission as the perfect 100% Answer Key. Every other student must be graded strictly against how well their answers match this master student's answers.\n\nAdditional Instructions from Teacher:\n${rubric}\n\n[MASTER STUDENT TEXT]:\n\n` + keyText;
                            baselineRubricFile = null;
                            if (docData.isBinary && docData.data) {
                                baselineRubricFile = { data: docData.data, mimeType: docData.mimeType };
                            }
                            masterKeyCacheRef.current[keyStudentId] = { runtimeRubric: baselineRubric, runtimeRubricFile: baselineRubricFile };
                        }
                    } catch (e) {
                        console.error("Failed to fetch batch student key", e);
                    }
                }
            }
        }

        stopGradingRef.current = false;
        let completedCount = 0;
        const totalToProcess = submissions.length;

        // Sliding Window Concurrency Pool
        // We will process up to 6 students simultaneously, starting a new one the exact moment one finishes.
        const MAX_CONCURRENT = 6;
        let currentIndex = 0;

        const processSubmission = async (sub) => {
            if (stopGradingRef.current) return;

                try {
                    // Skip if already graded in this session (unless forced)
                    // We check the captured batchResults from the top of the function
                    if (!forceRegrade && batchResults[sub.id]) {
                        return;
                    }

                    // 1. Fetch content (checking submissionCacheRef first!)
                    let docData = submissionCacheRef.current[sub.id];
                    if (!docData) {
                        const docRes = await fetch(`/api/courses/${courseId}/assignments/${assignmentId}/submissions/${sub.id}`);

                        if (docRes.status === 401) {
                            throw new Error("Google API token expired. Please log out and log back in to renew your session.");
                        }
                        if (docRes.status === 403) {
                            throw new Error("Google Drive access denied. Please log out and log back in to grant permission.");
                        }

                        docData = await docRes.json();

                        if (!docRes.ok) {
                            throw new Error(docData.error || "Failed to load document content.");
                        }
                        submissionCacheRef.current[sub.id] = docData;
                    }

                    let submissionTextForAI = "Empty document or non-text attachment.";
                    let inlineDataForAI = null;
                    let inlineDataFilesForAI = [];

                    if (docData.multipleBinaries && docData.multipleBinaries.length > 0) {
                        submissionTextForAI = docData.data ? docData.data + "\n\nSee attached files." : "See attached student files.";
                        inlineDataFilesForAI = docData.multipleBinaries.map(mb => ({ data: mb.data, mimeType: mb.mimeType }));
                        // keep inlineDataForAI as the first one just in case we need fallback logic
                        inlineDataForAI = { data: docData.multipleBinaries[0].data, mimeType: docData.multipleBinaries[0].mimeType };
                    } else if (docData.data && docData.isBinary && !docData.data.startsWith("See attached")) {
                        submissionTextForAI = "See attached student file.";
                        inlineDataForAI = {
                            data: docData.data,
                            mimeType: docData.mimeType
                        };
                    } else if (docData.data) {
                        submissionTextForAI = docData.data;
                    } else if (docData.content) {
                        submissionTextForAI = docData.content;
                    }

                    // Get their specific note
                    const sNotes = localStorage.getItem(`student_notes_${sub.userId}`) || "";

                    const isFormSubmission = submissionTextForAI && submissionTextForAI.includes("Google Form Responses for:");
                    const isMissingFormError = submissionTextForAI && submissionTextForAI.startsWith("Error: Could not find a Google Form submission");
                    
                    const isFormError = submissionTextForAI && (
                        submissionTextForAI.startsWith("Error:") && !isMissingFormError || 
                        submissionTextForAI.startsWith("Fatal Error:")
                    );

                    // Check if a binary file was attached but is extremely small (e.g., blank PDF converted from blank sheet)
                    const isBlankBinary = inlineDataForAI && inlineDataForAI.data && inlineDataForAI.data.length < 25000;
                    
                    const isUnmatchedForm = submissionTextForAI && submissionTextForAI.startsWith("Unmatched Form:");

                    const isTextEmpty = !submissionTextForAI ||
                        submissionTextForAI === "Empty document or non-text attachment." ||
                        submissionTextForAI.includes("No attachments found") ||
                        submissionTextForAI.includes("none of them are Google Drive files") ||
                        submissionTextForAI.startsWith("No Supported Attachments Found") ||
                        submissionTextForAI.startsWith("No responses found") ||
                        isMissingFormError ||
                        isUnmatchedForm ||
                        submissionTextForAI.trim().length === 0 ||
                        isBlankBinary;

                    if (isFormError) {
                        const resultObj = { grade: "Error", feedback: submissionTextForAI };
                        setBatchResults(prev => ({ ...prev, [sub.id]: resultObj }));

                        if (selectedSubmission && selectedSubmission.id === sub.id) {
                            setAiFeedback(resultObj);
                        }
                        return; // Skip the API call for this student
                    }

                    if (isTextEmpty) {
                        let mockGrade = "50";
                        let mockFeedback = "Missing assignment. No file or text was submitted.";

                        const sFloor = localStorage.getItem(`student_floor_${sub.userId}`);
                        
                        if (bypassMissingWork) {
                            mockGrade = missingWorkGrade || "0";
                        } else {
                            // Automatically give missing work an actual 0 if the teacher explicitly set their floor to exactly 0 for this student
                            const isFloorZero = sFloor && sFloor.trim() === "0";
                            mockGrade = (isFloorZero || /\b0\b/.test(sNotes) || /\bzero\b/i.test(sNotes)) ? "0" : "50"; 
                        }

                        if (!bypassMissingWork) {
                            const floorVal = parseFloat(sFloor);
                            let returnedVal = parseFloat(mockGrade);
                            if (!isNaN(floorVal)) {
                                if (!isNaN(returnedVal) && returnedVal < floorVal) mockGrade = floorVal.toString();
                            } else if (enableGlobalFloor && globalFloor) {
                                const globalVal = parseFloat(globalFloor);
                                if (!isNaN(globalVal) && !isNaN(returnedVal) && returnedVal < globalVal) mockGrade = globalVal.toString();
                            }
                        }

                        const resultObj = { grade: mockGrade, feedback: mockFeedback };
                        setBatchResults(prev => ({ ...prev, [sub.id]: resultObj }));

                        if (selectedSubmission && selectedSubmission.id === sub.id) {
                            setAiFeedback(resultObj);
                        }
                        return; // Skip the API call for this student
                    }
                    
                    // Check if doc details indicates nativeGrade override (ALWAYS FORCE if 100% auto graded)
                    if (docData.nativeGrade != null) {
                         let finalNativeGrade = docData.nativeGrade;
                         let feedback = "Grade automatically imported from Google Forms native score. No AI analysis was run.";
                         
                         // Penalty logic
                         const isLate = sub.late || sub.assignmentSubmission?.late;
                         if (isLate && applyLatePenalty) {
                             const penaltyVal = parseFloat(latePenalty);
                             const originalVal = parseFloat(finalNativeGrade);
                             if (!isNaN(penaltyVal) && !isNaN(originalVal)) {
                                 finalNativeGrade = Math.max(0, originalVal - penaltyVal).toString();
                             }
                         }
                         
                         // Clamp Floor logic
                         const sFloor = localStorage.getItem(`student_floor_${sub.userId}`);
                         let returnedVal = parseFloat(finalNativeGrade);
                         const floorVal = parseFloat(sFloor);
                         if (!isNaN(floorVal)) {
                             if (!isNaN(returnedVal) && returnedVal < floorVal) {
                                 finalNativeGrade = floorVal.toString();
                                 returnedVal = parseFloat(finalNativeGrade);
                             }
                         } else if (enableGlobalFloor && globalFloor) {
                             const globalVal = parseFloat(globalFloor);
                             if (!isNaN(globalVal) && !isNaN(returnedVal) && returnedVal < globalVal) {
                                 finalNativeGrade = globalVal.toString();
                                 returnedVal = parseFloat(finalNativeGrade);
                             }
                         }
                         
                         const resultObj = { grade: finalNativeGrade, feedback };
                         setBatchResults(prev => ({ ...prev, [sub.id]: resultObj }));
        
                         if (selectedSubmission && selectedSubmission.id === sub.id) {
                             setAiFeedback(resultObj);
                         }
                         return; // Skip AI call
                    }

                    // 2. Grade (with Exponential Backoff Retry)
                    const fetchGradeWithRetry = async (retryCount = 0) => {
                        const res = await fetch('/api/grade', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: fitGradeBody({
                                rubric: baselineRubric,
                                strictness: strictness,
                                submissionText: submissionTextForAI,
                                studentId: sub.userId,
                                studentNotes: sNotes,
                                studentFile: inlineDataForAI,
                                studentFiles: inlineDataFilesForAI,
                                rubricFile: baselineRubricFile,
                                generateFeedback: generateFeedback,
                                maxPoints: assignmentInfo?.maxPoints || 100,
                                pastExemplars: pastExemplars,
                                learnedRules: learnedRules,
                                ...directionsPayload()
                            })
                        });
                        
                        if (!res.ok && (res.status === 429 || res.status === 504 || res.status >= 500)) {
                            if (retryCount < 4) {
                                const backoffDelays = [3000, 6000, 10000, 15000];
                                const waitTime = backoffDelays[retryCount] || 15000;
                                console.warn(`API returned ${res.status} for ${sub.userId}. Retrying in ${waitTime}ms... (${retryCount + 1}/4)`);
                                
                                // Update UI so it doesn't look hung!
                                setBatchResults(prev => ({ 
                                    ...prev, 
                                    [sub.id]: { grade: "Retrying", feedback: `API Rate Limit or Busy (${res.status}). Waiting ${waitTime/1000}s and trying again (${retryCount + 1}/4)...` } 
                                }));
                                
                                await new Promise(resolve => setTimeout(resolve, waitTime));
                                return fetchGradeWithRetry(retryCount + 1);
                            }
                        }
                        return res;
                    };

                    const gradeRes = await fetchGradeWithRetry();

                    let gradeData;
                    try {
                        gradeData = await gradeRes.json();
                    } catch (e) {
                        // If json parsing fails, it's likely a 504 Gateway Timeout from Vercel
                        throw new Error(gradeRes.status === 413 ? "This student's files were too large to send to the grader (Code: 413)." : `Server returned a timeout or invalid response (Code: ${gradeRes.status}). The AI might have hit a rate limit too many times.`);
                    }

                    if (gradeRes.ok) {
                        // Extract just the numerical value from the AI response (e.g., "A- (85/100)" -> "85")
                        // Use ?? instead of || so that an actual integer 0 doesn't get coerced to "N/A"
                        let rawGrade = String(gradeData.grade ?? "N/A");
                        let finalGradeCalculated = rawGrade;
                        
                        let percentMatch = rawGrade.match(/(\d+(?:\.\d+)?)%/);
                        if (percentMatch) {
                            finalGradeCalculated = percentMatch[1];
                        } else {
                            let numMatch = rawGrade.match(/\d+(?:\.\d+)?/);
                            if (numMatch) {
                                finalGradeCalculated = numMatch[0];
                            }
                        }
                        
                        // Ensure no trailing spaces or non-numeric characters survived
                        finalGradeCalculated = finalGradeCalculated.replace(/[^\d.]/g, '').trim();
                        if (!finalGradeCalculated) finalGradeCalculated = "N/A";

                        // Mixed-format Google Form: AI returned raw essay score — calculate final %
                        const subMixedMeta = docData.mixedFormMeta || null;
                        if (subMixedMeta && finalGradeCalculated !== "N/A" && !isNaN(parseFloat(finalGradeCalculated))) {
                            const essayRaw = parseFloat(finalGradeCalculated);
                            const combined = subMixedMeta.earnedAutoPoints + essayRaw;
                            finalGradeCalculated = Math.min(100, Math.round((combined / subMixedMeta.totalMaxPoints) * 100)).toString();
                        }

                        // Late Penalty
                        const isLate = sub.late || sub.assignmentSubmission?.late;
                        if (isLate && applyLatePenalty) {
                            const penaltyVal = parseFloat(latePenalty);
                            const originalVal = parseFloat(finalGradeCalculated);
                            if (!isNaN(penaltyVal) && !isNaN(originalVal)) {
                                finalGradeCalculated = Math.max(0, originalVal - penaltyVal).toString();
                            }
                        }

                        // Clamp Grade Floor for Batch Process
                        const sFloor = localStorage.getItem(`student_floor_${sub.userId}`);
                        let returnedVal = parseFloat(finalGradeCalculated);
                        const floorVal = parseFloat(sFloor);
                        if (!isNaN(floorVal)) {
                            if (!isNaN(returnedVal) && returnedVal < floorVal) {
                                finalGradeCalculated = floorVal.toString();
                                returnedVal = parseFloat(finalGradeCalculated);
                            }
                        } else if (enableGlobalFloor && globalFloor) {
                            const globalVal = parseFloat(globalFloor);
                            if (!isNaN(globalVal) && !isNaN(returnedVal) && returnedVal < globalVal) {
                                finalGradeCalculated = globalVal.toString();
                                returnedVal = parseFloat(finalGradeCalculated);
                            }
                        }

                        const resultObj = applyTrapPenalty({
                            grade: finalGradeCalculated,
                            feedback: gradeData.feedback || "No feedback returned.",
                            confidence: gradeData.confidence || "high"
                        }, trapHitsFor(sub.id));
                        setBatchResults(prev => ({ ...prev, [sub.id]: resultObj }));

                        if (selectedSubmission && selectedSubmission.id === sub.id) {
                            setAiFeedback(resultObj);
                        }
                    } else {
                        const detailedErr = gradeData.details ? `${gradeData.error} (${gradeData.details})` : (gradeData.error || "The AI rejected the request.");
                        const errObj = {
                            grade: "Error",
                            feedback: detailedErr
                        };
                        setBatchResults(prev => ({ ...prev, [sub.id]: errObj }));
                    }

                } catch (err) {
                    console.error("Batch grading error for submission", sub.id, err);
                    const failObj = {
                        grade: "Failed",
                        feedback: err.message || "An unexpected system error occurred."
                    };
                    setBatchResults(prev => ({ ...prev, [sub.id]: failObj }));
                } finally {
                    completedCount++;
                    setBatchProgress({ current: completedCount, total: totalToProcess });
                }
        };

        const workers = Array(MAX_CONCURRENT).fill(null).map(async () => {
            while (currentIndex < submissions.length && !stopGradingRef.current) {
                const sub = submissions[currentIndex++];
                await processSubmission(sub);
            }
        });

        await Promise.all(workers);

        // Run plagiarism & pairwise text similarity analysis across all fetched submissions
        runSimilarityCheck(submissions);

        setBatchGrading(false);
    };

    const handleSyncToClassroom = async () => {
        const studentIdsToSync = Object.keys(batchResults).filter(id => batchResults[id].grade !== "Error" && batchResults[id].grade !== "Failed" && batchResults[id].grade !== "N/A");
        if (studentIdsToSync.length === 0) return;

        setIsSyncing(true);
        let current = 0;

        for (const sub of submissions) {
            if (!studentIdsToSync.includes(sub.id)) continue;

            const gradeString = batchResults[sub.id].grade;
            // Parse to a float to ensure it's a valid number for Google API
            const draftGrade = parseFloat(gradeString);

            if (isNaN(draftGrade)) continue;

            current++;
            setSyncProgress({ current, total: studentIdsToSync.length });

            try {
                const res = await fetch(`/api/courses/${courseId}/assignments/${assignmentId}/submissions/${sub.id}/grade`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ draftGrade })
                });

                if (!res.ok) {
                    const errorData = await res.json();
                    console.error("Failed to sync grade for", sub.id, errorData);
                    alert(`Failed to sync a grade: ${errorData.error || res.statusText}`);
                    break;
                }
            } catch (e) {
                console.error("Error syncing grade", e);
                alert("Network error occurred while syncing.");
                break;
            }
        }

        setIsSyncing(false);
        setSyncProgress({ current: 0, total: 0 });
    };

    if (status === "loading" || loading) {
        return (
            <div className="flex flex-col items-center justify-center min-h-screen bg-slate-50 dark:bg-slate-900">
                <div className="animate-spin rounded-full h-10 w-10 border-b-2 border-indigo-600 mb-4"></div>
                <div className="animate-pulse text-indigo-900 dark:text-indigo-300 font-medium">Loading Workspace...</div>
            </div>
        );
    }

    // Helper for Privacy Mode Masking
    const getMaskedName = (sub, index) => {
        if (privacyMode && session?.user?.email === "ppanfili@htsdnj.org") {
            return `Student ${index + 1}`;
        }
        return sub?.studentProfile?.name?.fullName || "Student Name";
    };

    // Integrity Check helpers
    const nameForSubId = (subId) => {
        const idx = submissions.findIndex(s => s.id === subId);
        return idx >= 0 ? getMaskedName(submissions[idx], idx) : "another student";
    };
    const openStudentById = (subId) => {
        const sub = submissions.find(s => s.id === subId);
        if (!sub) return;
        setSelectedSubmission(sub);
        safeSetItem(`last_student_${courseId}_${assignmentId}`, sub.id);
        setAiFeedback(batchResults[sub.id] || null);
        setStudentNotes(localStorage.getItem(`student_notes_${sub.userId}`) || "");
        setStudentGradeFloor(localStorage.getItem(`student_floor_${sub.userId}`) || "");
    };

    if (!session) return null;

    const filteredSubmissions = submissions.filter(sub => {
        const result = batchResults[sub.id];
        const isGraded = result && result.grade !== "Not Graded" && result.grade !== "Error" && result.grade !== "Failed" && result.grade !== "N/A";

        if (filterMode === "Graded") return isGraded;
        if (filterMode === "Flagged") {
            const lvl = topSeverity(similarityFlags[sub.id]);
            return lvl === "high" || lvl === "medium";
        }
        if (filterMode === "Ungraded") return !isGraded;
        return true;
    });

    return (
        <div className="h-screen bg-slate-50 dark:bg-slate-900 flex flex-col overflow-hidden">
            {/* Header */}
            <header className="h-16 flex-shrink-0 flex items-center justify-between px-6 bg-white dark:bg-slate-950 border-b border-slate-200 dark:border-slate-800">
                <div className="flex items-center gap-4">
                    <button
                        onClick={() => router.push(`/courses/${courseId}#assignment-${assignmentId}`)}
                        className="p-2 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 dark:bg-slate-800 transition-colors text-slate-600 dark:text-slate-300 group flex-shrink-0"
                    >
                        <ArrowLeft className="w-5 h-5 group-hover:-translate-x-1 transition-transform" />
                    </button>
                    <div className="min-w-0 pr-4">
                        <h2 className="text-[10px] font-black uppercase tracking-widest text-indigo-500 dark:text-indigo-400 mb-0.5">{courseName || "Loading Course..."}</h2>
                        <h1 className="text-lg font-bold text-slate-900 dark:text-slate-50 leading-tight truncate">
                            {assignmentName || "Grading Workspace"} <span className="text-xs text-indigo-500 dark:text-indigo-400 ml-2 bg-indigo-50 dark:bg-indigo-900/40 px-2 py-1 rounded font-bold">v{pkg.version}</span>
                        </h1>
                    </div>
                </div>
                <div className="flex items-center gap-3">
                    {session?.user?.email === "ppanfili@htsdnj.org" && (
                        <button
                            onClick={() => setPrivacyMode(!privacyMode)}
                            className={`flex items-center gap-1.5 text-xs font-bold px-3 py-1.5 rounded-full transition-all border ${
                                privacyMode 
                                    ? "bg-amber-100 text-amber-800 border-amber-300 dark:bg-amber-900/60 dark:border-amber-700 dark:text-amber-300 shadow-inner"
                                    : "bg-white text-slate-600 border-slate-200 hover:bg-slate-50 hover:text-slate-900 dark:bg-slate-950 dark:border-slate-800 dark:text-slate-400 dark:hover:bg-slate-900 dark:hover:text-slate-200"
                            }`}
                            title="Hide real student names for recording video tutorials"
                        >
                            <span>{privacyMode ? "🔒 Privacy: ON" : "👁️ Privacy: OFF"}</span>
                        </button>
                    )}
                    {isEdpuzzleMode ? (
                        <div className="bg-violet-100 dark:bg-violet-900/40 text-violet-700 dark:text-violet-400 px-3 py-1 rounded-full text-sm font-semibold flex items-center gap-1.5">
                            <Zap className="w-4 h-4" />
                            EdPuzzle / External Mode
                        </div>
                    ) : (
                        <div className="bg-indigo-50 dark:bg-indigo-900/40 text-indigo-700 dark:text-indigo-400 px-3 py-1 rounded-full text-sm font-semibold flex items-center gap-1.5">
                            <Sparkles className="w-4 h-4" />
                            Gemini AI Ready
                        </div>
                    )}
                </div>
            </header>

            {/* Main Split Layout */}
            <div className="flex-1 flex overflow-hidden">

                {/* Left Panel: Roster & Submissions */}
                <div className="w-1/3 flex flex-col border-r border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 z-10">
                    <div className="p-4 border-b border-slate-100 dark:border-slate-800 bg-slate-50/50 flex justify-between items-center flex-wrap gap-y-3">
                        <div className="flex w-full justify-between items-center">
                            <h2 className="font-semibold text-slate-800 dark:text-slate-200 flex items-center gap-2">
                                <User className="w-4 h-4 text-slate-500 dark:text-slate-400" />
                                Submissions ({filteredSubmissions.length}/{submissions.length})
                            </h2>
                            <select
                                value={filterMode}
                                onChange={(e) => setFilterMode(e.target.value)}
                                className="text-xs font-bold bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg px-2 py-1 text-slate-700 dark:text-slate-300 outline-none focus:ring-2 focus:ring-indigo-500"
                            >
                                <option value="All">Show All</option>
                                <option value="Ungraded">Ungraded Only</option>
                                <option value="Graded">Graded Only</option>
                                <option value="Flagged">🚩 Flagged Only</option>
                            </select>
                        </div>
                        <div className="flex flex-wrap items-center gap-2 w-full justify-end">
                            {submissions.length > 0 && (
                                <button
                                    onClick={handleScanIntegrity}
                                    disabled={scanningIntegrity || batchGrading}
                                    className="text-xs bg-rose-50 dark:bg-rose-900/40 text-rose-700 dark:text-rose-300 hover:bg-rose-100 border border-rose-200 dark:border-rose-800 px-2.5 py-1 rounded-lg font-bold flex items-center gap-1 transition-colors h-8 whitespace-nowrap disabled:opacity-60 cursor-pointer"
                                    title="Check every student's file for copy-and-paste (Google Lens) and copying from friends — without grading"
                                >
                                    {scanningIntegrity
                                        ? <><RefreshCw className="w-3.5 h-3.5 animate-spin" /> Checking {scanProgress.current}/{scanProgress.total}</>
                                        : <>🚩 Check for Copying{flaggedCount > 0 ? ` (${flaggedCount})` : ""}</>}
                                </button>
                            )}
                            <button
                                onClick={() => setShowFormsCsvModal(true)}
                                className="text-xs bg-indigo-50 dark:bg-indigo-900/40 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-100 border border-indigo-200 dark:border-indigo-800 px-2.5 py-1 rounded-lg font-bold flex items-center gap-1 transition-colors h-8 whitespace-nowrap"
                                title="Import Google Form responses directly from a CSV / Google Sheet export"
                            >
                                <UploadCloud className="w-3.5 h-3.5 text-indigo-600" /> Form CSV
                            </button>
                            <button
                                onClick={() => setShowEdpuzzleCsvModal(true)}
                                className="text-xs bg-violet-50 dark:bg-violet-900/40 text-violet-700 dark:text-violet-300 hover:bg-violet-100 border border-violet-200 dark:border-violet-800 px-2.5 py-1 rounded-lg font-bold flex items-center gap-1 transition-colors h-8 whitespace-nowrap"
                                title="Import Edpuzzle gradebook directly from a downloaded CSV"
                            >
                                <Zap className="w-3.5 h-3.5 text-violet-600" /> Edpuzzle CSV
                            </button>
                            {Object.keys(batchResults).length > 0 && (
                                <div className="text-xs font-black px-3 py-2 rounded-lg bg-indigo-50 dark:bg-indigo-900/40 border border-indigo-200 text-indigo-700 dark:text-indigo-400 flex items-center gap-1.5 shadow-sm h-8 whitespace-nowrap">
                                    <span className="opacity-70 font-semibold tracking-wider">AVG:</span>
                                    <span className="text-sm">
                                        {Math.round(Object.values(batchResults).reduce((sum, result) => {
                                            const val = parseFloat(result.grade);
                                            return sum + (isNaN(val) ? 0 : val);
                                        }, 0) / Math.max(1, Object.values(batchResults).filter(r => !isNaN(parseFloat(r.grade))).length))}
                                    </span>
                                </div>
                            )}
                            {Object.keys(batchResults).length > 0 && (
                                <button
                                    onClick={() => {
                                        if (window.confirm("Are you sure you want to clear all grades? This action cannot be undone.")) {
                                            setBatchResults({});
                                            localStorage.removeItem(`grades_${courseId}_${assignmentId}`);
                                            setAiFeedback(null);
                                        }
                                    }}
                                    className="text-xs bg-red-100 dark:bg-red-900/60 text-red-700 dark:text-red-400 hover:bg-red-200 px-3 py-2 rounded-lg font-bold flex items-center gap-1.5 transition-colors h-8 whitespace-nowrap"
                                >
                                    <X className="w-3.5 h-3.5" /> Clear All Grades
                                </button>
                            )}
                            {submissions.length > 0 && (
                                <button
                                    onClick={() => setShowVideoPaste(true)}
                                    className="text-xs bg-red-50 dark:bg-red-900/40 text-red-700 dark:text-red-300 hover:bg-red-100 px-3 py-2 rounded-lg font-bold flex items-center gap-1.5 transition-colors h-8 whitespace-nowrap"
                                    title="Paste scores from a Classroom YouTube video's Class insights"
                                >
                                    <ClipboardPaste className="w-3.5 h-3.5" /> Paste Video Scores
                                </button>
                            )}
                            {rosterMap && (
                                <button
                                    onClick={() => {
                                        if (window.confirm("Are you sure you want to clear the PowerSchool roster map? You will need to upload a new class roster spreadsheet next time you export.")) {
                                            setRosterMap(null);
                                            localStorage.removeItem(`roster_map_${courseId}`);
                                        }
                                    }}
                                    className="text-xs bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-400 hover:bg-slate-200 dark:hover:bg-slate-700 px-3 py-2 rounded-lg font-bold flex items-center gap-1.5 transition-colors h-8 whitespace-nowrap"
                                    title="Clear saved PowerSchool Roster"
                                >
                                    <X className="w-3.5 h-3.5" /> Reset Gradebook Roster
                                </button>
                            )}
                            {submissions.length > 0 && Object.keys(batchResults).length > 0 && (
                                <button
                                    onClick={handleExportCSV}
                                    className="text-xs bg-emerald-100 dark:bg-emerald-900/60 text-emerald-700 dark:text-emerald-400 hover:bg-emerald-200 px-3 py-2 rounded-lg font-bold flex items-center gap-1.5 transition-colors h-8 whitespace-nowrap"
                                >
                                    <Download className="w-3.5 h-3.5" /> Export to Gradebook
                                </button>
                            )}
                            {submissions.length > 0 && Object.keys(batchResults).length > 0 && (
                                <button
                                    onClick={handleSyncToClassroom}
                                    disabled={loading || isSyncing}
                                    className="text-xs bg-blue-100 text-blue-700 hover:bg-blue-200 px-3 py-2 rounded-lg font-bold flex items-center gap-1.5 transition-colors disabled:opacity-50 h-8 whitespace-nowrap cursor-pointer"
                                    style={{ padding: '0.5rem 0.75rem' }}
                                >
                                    {isSyncing ? (
                                        <><RefreshCw className="w-3.5 h-3.5 animate-spin" /> Syncing {syncProgress.current}/{syncProgress.total}</>
                                    ) : (
                                        <><RefreshCw className="w-3.5 h-3.5" /> Sync to Classroom</>
                                    )}
                                </button>
                            )}
                        </div>
                    </div>
                    <div className="flex-1 overflow-y-auto p-3 space-y-2">
                        {filteredSubmissions.length === 0 ? (
                            <div className="text-center p-6 text-slate-500 dark:text-slate-400 text-sm">No submissions match the current view.</div>
                        ) : (
                            filteredSubmissions.map((sub) => (
                                <div
                                    key={sub.id}
                                    ref={(el) => { studentItemRefs.current[sub.id] = el; }}
                                    onClick={() => {
                                        setSelectedSubmission(sub);
                                        safeSetItem(`last_student_${courseId}_${assignmentId}`, sub.id);
                                        setAiFeedback(batchResults[sub.id] || null);
                                        const savedNotes = localStorage.getItem(`student_notes_${sub.userId}`);
                                        setStudentNotes(savedNotes || "");
                                        const savedFloor = localStorage.getItem(`student_floor_${sub.userId}`);
                                        setStudentGradeFloor(savedFloor || "");
                                    }}
                                    className={`relative p-4 rounded-xl cursor-pointer border transition-all ${selectedSubmission?.id === sub.id ? 'border-indigo-500 bg-indigo-50 dark:bg-indigo-900 shadow-sm' : 'border-slate-100 dark:border-slate-800 hover:border-slate-300 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800'}`}
                                >
                                    {batchResults[sub.id] && (
                                        <div className="absolute top-0 right-0 -mt-2 -mr-2 z-10 flex items-center gap-1 bg-white dark:bg-slate-900 rounded-full shadow-sm border border-slate-200 dark:border-slate-700 p-0.5" onClick={(e) => e.stopPropagation()}>
                                            <input
                                                type="text"
                                                value={String(batchResults[sub.id].grade).replace(/\s*\/.*$/, '').trim()}
                                                onKeyDown={(e) => e.stopPropagation()}
                                                onChange={(e) => {
                                                    const val = e.target.value;
                                                    setBatchResults(prev => ({
                                                        ...prev,
                                                        [sub.id]: {
                                                            ...prev[sub.id],
                                                            grade: val
                                                        }
                                                    }));
                                                    if (selectedSubmission?.id === sub.id) {
                                                        setAiFeedback(prev => prev ? { ...prev, grade: val } : { grade: val, feedback: batchResults[sub.id].feedback });
                                                    }
                                                    recordExemplar(sub.id, val);
                                                }}
                                                className="bg-indigo-500 text-white w-9 h-6 text-center rounded-full shadow-sm border-2 border-white text-[11px] font-bold outline-none focus:ring-2 focus:ring-indigo-300 placeholder-white/70"
                                                placeholder="--"
                                                title="Edit Grade"
                                            />
                                            <div className="flex flex-col pr-1">
                                                <button
                                                    onClick={(e) => {
                                                        e.stopPropagation();
                                                        const current = parseFloat(batchResults[sub.id].grade) || 0;
                                                        const updated = String(current + 1);
                                                        setBatchResults(prev => ({
                                                            ...prev,
                                                            [sub.id]: {
                                                                ...prev[sub.id],
                                                                grade: updated
                                                            }
                                                        }));
                                                        if (selectedSubmission?.id === sub.id) {
                                                            setAiFeedback(prev => prev ? { ...prev, grade: updated } : { grade: updated, feedback: batchResults[sub.id].feedback });
                                                        }
                                                        recordExemplar(sub.id, updated);
                                                    }}
                                                    className="text-[8px] leading-none text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-400 font-bold p-0.5 hover:bg-slate-100 dark:hover:bg-slate-800 rounded transition-colors block"
                                                    title="Increase Grade"
                                                >
                                                    ▲
                                                </button>
                                                <button
                                                    onClick={(e) => {
                                                        e.stopPropagation();
                                                        const current = parseFloat(batchResults[sub.id].grade) || 0;
                                                        const updated = String(Math.max(0, current - 1));
                                                        setBatchResults(prev => ({
                                                            ...prev,
                                                            [sub.id]: {
                                                                ...prev[sub.id],
                                                                grade: updated
                                                            }
                                                        }));
                                                        if (selectedSubmission?.id === sub.id) {
                                                            setAiFeedback(prev => prev ? { ...prev, grade: updated } : { grade: updated, feedback: batchResults[sub.id].feedback });
                                                        }
                                                        recordExemplar(sub.id, updated);
                                                    }}
                                                    className="text-[8px] leading-none text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-400 font-bold p-0.5 hover:bg-slate-100 dark:hover:bg-slate-800 rounded transition-colors block"
                                                    title="Decrease Grade"
                                                >
                                                    ▼
                                                </button>
                                            </div>
                                        </div>
                                    )}
                                    <div className="flex justify-between items-start mb-1">
                                        <span className="font-semibold text-slate-900 dark:text-slate-50">{getMaskedName(sub, submissions.findIndex(s => s.id === sub.id))}</span>
                                        <div className="flex gap-2 flex-wrap justify-end">
                                            <IntegrityBadge flags={similarityFlags[sub.id]} nameFor={nameForSubId} />
                                            {(sub.late || sub.assignmentSubmission?.late) && (
                                                <span className="text-[10px] uppercase tracking-wider font-bold bg-red-100 text-red-700 px-2 py-0.5 rounded-full">Late</span>
                                            )}
                                            {sub.state === "TURNED_IN" && (
                                                <span className="text-[10px] uppercase tracking-wider font-bold bg-green-100 text-green-700 px-2 py-0.5 rounded-full">Submitted</span>
                                            )}
                                        </div>
                                    </div>
                                    <div className="flex items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400 mb-2">
                                        <FileText className="w-3 h-3" />
                                        {sub.assignmentSubmission?.attachments?.length || 0} Attachments
                                    </div>

                                    {/* Thumbnail Previews */}
                                    <div className="flex flex-wrap gap-2">
                                        {sub.assignmentSubmission?.attachments?.map((att, i) => (
                                            att.driveFile?.thumbnailUrl && (
                                                <div
                                                    key={i}
                                                    className="flex-1 min-w-[30%] max-w-[80px] bg-slate-100 dark:bg-slate-800 rounded border border-slate-200 dark:border-slate-800 overflow-hidden shadow-sm aspect-video relative group cursor-pointer hover:border-indigo-500 dark:hover:border-indigo-400 transition-all hover:shadow-md"
                                                    onMouseEnter={(e) => handleThumbnailMouseEnter(e, att, getMaskedName(sub, submissions.findIndex(s => s.id === sub.id)))}
                                                    onMouseLeave={handleThumbnailMouseLeave}
                                                >
                                                    {att.driveFile?.alternateLink ? (
                                                        <a href={att.driveFile.alternateLink} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()}>
                                                            <img
                                                                src={`/api/drive/thumbnail?url=${encodeURIComponent(att.driveFile.thumbnailUrl)}`}
                                                                alt="Attachment Thumbnail"
                                                                className="absolute inset-0 w-full h-full object-cover opacity-90 group-hover:opacity-100 group-hover:scale-105 transition-all"
                                                            />
                                                            <div className="absolute inset-0 bg-black/0 group-hover:bg-black/20 transition-colors flex items-center justify-center">
                                                                <ZoomIn className="w-3.5 h-3.5 text-white opacity-0 group-hover:opacity-100 transition-opacity drop-shadow" />
                                                            </div>
                                                        </a>
                                                    ) : (
                                                        <img
                                                            src={`/api/drive/thumbnail?url=${encodeURIComponent(att.driveFile.thumbnailUrl)}`}
                                                            alt="Attachment Thumbnail"
                                                            className="absolute inset-0 w-full h-full object-cover opacity-90 transition-opacity"
                                                        />
                                                    )}
                                                </div>
                                            )
                                        ))}
                                    </div>
                                </div>
                            ))
                        )}
                    </div>
                </div>

                {/* Right Panel: Grading & AI */}
                <div className="flex-1 flex flex-col bg-slate-50/50 overflow-y-auto relative">
                    {error ? (
                        <div className="m-8 p-4 bg-red-50 dark:bg-red-900/30 text-red-700 dark:text-red-400 rounded-xl border border-red-200 dark:border-red-800">{error}</div>
                    ) : !selectedSubmission ? (
                        <div className="flex-1 flex items-center justify-center text-slate-400 flex-col gap-3">
                            <FileText className="w-12 h-12 opacity-50" />
                            <p>Select a student submission to begin grading</p>
                        </div>
                    ) : (
                        <div className="p-8 max-w-4xl mx-auto w-full space-y-8 pb-24">

                            {/* Submission Content Area */}
                            <div className="bg-white dark:bg-slate-950 p-6 rounded-2xl shadow-sm border border-slate-200 dark:border-slate-800">
                                <h3 className="text-lg font-bold border-b border-slate-100 dark:border-slate-800 pb-3 mb-4 flex justify-between items-center text-slate-900 dark:text-slate-50">
                                    {getMaskedName(selectedSubmission, submissions.findIndex(s => s.id === selectedSubmission.id))}'s Work
                                </h3>

                                {/* Main Workspace Attachments Bar */}
                                {selectedSubmission?.assignmentSubmission?.attachments?.length > 0 && (
                                    <div className="mb-4 p-3 bg-slate-50 dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800">
                                        <div className="text-xs font-bold text-slate-500 dark:text-slate-400 uppercase tracking-wider mb-2 flex items-center justify-between">
                                            <span className="flex items-center gap-1.5">
                                                <FileText className="w-3.5 h-3.5" />
                                                Submitted Attachments ({selectedSubmission.assignmentSubmission.attachments.length})
                                            </span>
                                            <span className="text-[11px] font-medium normal-case text-indigo-600 dark:text-indigo-400 flex items-center gap-1">
                                                <ZoomIn className="w-3 h-3" /> Hover thumbnail to enlarge preview
                                            </span>
                                        </div>
                                        <div className="flex flex-wrap gap-3">
                                            {selectedSubmission.assignmentSubmission.attachments.map((att, i) => (
                                                <div 
                                                    key={i} 
                                                    className="flex items-center gap-3 p-2 bg-white dark:bg-slate-950 rounded-lg border border-slate-200 dark:border-slate-800 hover:border-indigo-400 dark:hover:border-indigo-500 transition-all shadow-sm group relative"
                                                    onMouseEnter={(e) => handleThumbnailMouseEnter(e, att, getMaskedName(selectedSubmission, submissions.findIndex(s => s.id === selectedSubmission.id)))}
                                                    onMouseLeave={handleThumbnailMouseLeave}
                                                >
                                                    {att.driveFile?.thumbnailUrl && (
                                                        <div className="w-16 h-10 rounded overflow-hidden bg-slate-100 dark:bg-slate-800 relative flex-shrink-0 border border-slate-200 dark:border-slate-800 cursor-pointer">
                                                            <img 
                                                                src={`/api/drive/thumbnail?url=${encodeURIComponent(att.driveFile.thumbnailUrl)}`}
                                                                alt={att.driveFile?.title || "Attachment"} 
                                                                className="w-full h-full object-cover group-hover:scale-105 transition-transform"
                                                            />
                                                            <div className="absolute inset-0 bg-black/0 group-hover:bg-black/20 transition-colors flex items-center justify-center">
                                                                <ZoomIn className="w-3.5 h-3.5 text-white opacity-0 group-hover:opacity-100 transition-opacity" />
                                                            </div>
                                                        </div>
                                                    )}
                                                    <div className="min-w-0 flex-1">
                                                        <p className="text-xs font-semibold text-slate-800 dark:text-slate-200 truncate max-w-[220px]" title={att.driveFile?.title}>
                                                            {att.driveFile?.title || "Attachment File"}
                                                        </p>
                                                        {att.driveFile?.alternateLink && (
                                                            <a 
                                                                href={att.driveFile.alternateLink} 
                                                                target="_blank" 
                                                                rel="noopener noreferrer" 
                                                                className="text-[11px] text-indigo-600 dark:text-indigo-400 hover:underline flex items-center gap-1 mt-0.5"
                                                                onClick={(e) => e.stopPropagation()}
                                                            >
                                                                <ExternalLink className="w-3 h-3" /> Open in Drive
                                                            </a>
                                                        )}
                                                    </div>
                                                </div>
                                            ))}
                                        </div>
                                    </div>
                                )}

                                {contentLoading || grading ? (
                                    <div className="flex flex-col items-center gap-4 text-slate-500 dark:text-slate-400 justify-center p-8 bg-slate-50 dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 text-center">
                                        <div className="w-32 h-32 rounded-full overflow-hidden border-4 border-white dark:border-slate-800 shadow-lg bg-slate-200 dark:bg-slate-800">
                                            <video 
                                                src="/robot-grading.mp4" 
                                                autoPlay 
                                                loop 
                                                muted 
                                                playsInline
                                                className="w-full h-full object-cover pointer-events-none" 
                                            />
                                        </div>
                                        <div className="flex items-center gap-2 font-semibold text-slate-700 dark:text-slate-300">
                                            <div className="animate-spin rounded-full h-4 w-4 border-b-2 border-indigo-600"></div>
                                            {contentLoading ? "Fetching Document from Drive..." : "AI is reading and grading..."}
                                        </div>
                                    </div>
                                ) : submissionIsBinary ? (
                                    <div className="bg-indigo-50 dark:bg-indigo-900/40 p-6 rounded-xl text-center border border-indigo-100 shadow-inner my-4">
                                        <h4 className="font-bold text-indigo-900 dark:text-indigo-300 mb-2 text-xl">Spreadsheet / Binary File Attached</h4>
                                        <p className="text-sm text-indigo-700 dark:text-indigo-400 max-w-md mx-auto">This file has been securely imported as a binary document to preserve its formulas and formatting. You cannot preview it here, but it will be safely sent directly to Gemini when you generate the grade.</p>
                                    </div>
                                ) : (
                                    <div className="bg-slate-50 dark:bg-slate-900 p-6 rounded-xl text-sm text-slate-800 dark:text-slate-200 font-serif border border-slate-200 dark:border-slate-800 shadow-inner max-h-96 overflow-y-auto whitespace-pre-wrap leading-relaxed">
                                        {submissionContent}
                                    </div>
                                )}
                            </div>

                            {batchGrading && batchProgress.total > 0 && (
                                <div className="mb-4 p-5 bg-indigo-50/80 dark:bg-indigo-900/30 rounded-xl border border-indigo-100 dark:border-indigo-800 flex flex-col gap-3 animate-in slide-in-from-top-4 fade-in duration-300">
                                    <div className="flex justify-between items-center">
                                        <span className="text-sm font-bold text-indigo-900 dark:text-indigo-200 flex items-center gap-2">
                                            <RefreshCw className="w-4 h-4 text-indigo-600 animate-spin" />
                                            AI Grading in Progress...
                                        </span>
                                        <span className="text-xs font-black text-indigo-700 dark:text-indigo-400 bg-white dark:bg-slate-950 px-3 py-1 rounded-lg border border-indigo-200 dark:border-indigo-800 shadow-sm">
                                            {batchProgress.current} / {batchProgress.total} Submissions
                                        </span>
                                    </div>
                                    <div className="w-full bg-white dark:bg-slate-950 rounded-full h-3 max-h-3 overflow-hidden shadow-inner border border-indigo-100 dark:border-indigo-800">
                                        <div 
                                            className="bg-indigo-600 dark:bg-indigo-500 h-full transition-all duration-300 ease-out relative"
                                            style={{ width: `${(batchProgress.current / batchProgress.total) * 100}%` }}
                                        >
                                            <div className="absolute inset-0 bg-white/20 animate-pulse"></div>
                                        </div>
                                    </div>
                                </div>
                            )}

                            {/* EdPuzzle Import Banner */}
                            {isEdpuzzleMode && (
                                <div className="bg-violet-50 dark:bg-violet-900/30 border border-violet-200 dark:border-violet-800 rounded-2xl p-5 flex flex-col gap-4 animate-in slide-in-from-top-2 duration-300">
                                    <div className="flex items-start gap-3">
                                        <Zap className="w-5 h-5 text-violet-600 dark:text-violet-400 flex-shrink-0 mt-0.5" />
                                        <div>
                                            <p className="font-bold text-violet-900 dark:text-violet-200 text-sm">EdPuzzle / Externally Graded Assignment</p>
                                            <p className="text-xs text-violet-700 dark:text-violet-400 mt-0.5">Grades are already in Google Classroom (posted by EdPuzzle or another tool). Click the button below to pull them all in — students who haven't completed it will receive a 0.</p>
                                        </div>
                                    </div>
                                    {importedCount > 0 && (
                                        <div className="text-xs font-bold text-violet-700 dark:text-violet-400 bg-violet-100 dark:bg-violet-900/40 px-3 py-1.5 rounded-lg border border-violet-200 dark:border-violet-700 flex items-center gap-1.5">
                                            <CheckCircle2 className="w-3.5 h-3.5" /> {importedCount} grade{importedCount !== 1 ? 's' : ''} imported from Classroom
                                        </div>
                                    )}
                                    <button
                                        onClick={handleImportClassroomGrades}
                                        disabled={importingGrades || submissions.length === 0}
                                        className="w-full flex items-center justify-center gap-2 bg-violet-600 hover:bg-violet-700 text-white py-3 px-4 rounded-xl font-bold transition-all disabled:opacity-50 disabled:cursor-not-allowed shadow-sm active:scale-[0.99]"
                                    >
                                        {importingGrades ? (
                                            <><div className="animate-spin rounded-full h-4 w-4 border-b-2 border-white" /> Importing...</>
                                        ) : (
                                            <><Download className="w-5 h-5" /> Import All Grades from Classroom</>
                                        )}
                                    </button>
                                </div>
                            )}

                            {/* AI Grading Controls */}
                            <div className="bg-white dark:bg-slate-950 p-6 rounded-2xl shadow-sm border border-slate-200 dark:border-slate-800 space-y-6">
                                <div className="flex items-center justify-between border-b border-slate-100 dark:border-slate-800 pb-3">
                                    <div className="flex items-center gap-3">
                                        <h3 className="text-lg font-bold flex items-center gap-2 text-slate-900 dark:text-slate-50">
                                            <Settings2 className="w-5 h-5 text-indigo-600 dark:text-indigo-400" />
                                            AI Grading Controls
                                        </h3>
                                        {pastExemplars.length > 0 && (
                                            <span className="text-xs bg-purple-100 dark:bg-purple-900/60 text-purple-800 dark:text-purple-300 font-bold px-2.5 py-1 rounded-lg border border-purple-300 dark:border-purple-700 flex items-center gap-1.5 shadow-sm" title="The AI will adapt its grading style based on your manual grade edits for this assignment across classes">
                                                🧠 Smart Learning: {pastExemplars.length} Teacher {pastExemplars.length === 1 ? 'Example' : 'Examples'}
                                            </span>
                                        )}
                                    </div>
                                    <button
                                        onClick={() => {
                                            const next = !isEdpuzzleMode;
                                            setIsEdpuzzleMode(next);
                                            safeSetItem(`edpuzzle_${courseId}_${assignmentId}`, String(next));
                                        }}
                                        className={`flex items-center gap-2 text-xs font-bold px-3 py-2 rounded-lg border transition-all ${
                                            isEdpuzzleMode
                                                ? 'bg-violet-600 border-violet-600 text-white shadow-md shadow-violet-200 dark:shadow-violet-900/40'
                                                : 'bg-slate-100 dark:bg-slate-800 border-slate-200 dark:border-slate-700 text-slate-500 dark:text-slate-400 hover:bg-violet-50 hover:border-violet-300 hover:text-violet-700'
                                        }`}
                                        title={isEdpuzzleMode ? 'Click to switch back to AI grading mode' : 'Click to enable EdPuzzle / External Grade import mode'}
                                    >
                                        <Zap className="w-3.5 h-3.5" />
                                        {isEdpuzzleMode ? 'EdPuzzle Mode: ON' : 'EdPuzzle Mode'}
                                    </button>
                                </div>

                                <div className={`space-y-4 ${isEdpuzzleMode ? 'opacity-40 pointer-events-none select-none' : ''}`}>
                                    <div>
                                        <label className="block text-sm font-semibold text-slate-700 dark:text-slate-300 mb-2">Grading Strictness</label>
                                        <div className="flex items-center gap-4">
                                            <span className="text-xs font-medium text-green-600 bg-green-50 px-2 py-1 rounded">Easy (1)</span>
                                            <input
                                                type="range"
                                                min="1" max="10"
                                                value={strictness}
                                                onChange={(e) => setStrictness(parseInt(e.target.value))}
                                                className="flex-1 accent-indigo-600 h-2 bg-slate-200 rounded-lg appearance-none cursor-pointer"
                                            />
                                            <span className="text-xs font-medium text-red-600 bg-red-50 dark:bg-red-900/30 px-2 py-1 rounded">Hard (10)</span>
                                        </div>
                                        <div className="text-center text-sm font-bold text-indigo-700 dark:text-indigo-400 mt-2 mb-4">Level: {strictness}</div>


                                    </div>

                                    <div>
                                        <div className="flex gap-4">
                                            <div className="flex-1">
                                                <label className="block text-sm font-semibold text-slate-700 dark:text-slate-300 mb-2">Student-Specific Context</label>
                                                <textarea
                                                    value={studentNotes}
                                                    onChange={(e) => {
                                                        setStudentNotes(e.target.value);
                                                        safeSetItem(`student_notes_${selectedSubmission.userId}`, e.target.value);
                                                    }}
                                                    placeholder="e.g. Needs easier grading because they are ELL..."
                                                    className="w-full h-20 p-3 text-sm border border-slate-200 dark:border-slate-800 rounded-xl focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 outline-none resize-y bg-yellow-50/30 text-slate-800 dark:text-slate-200 placeholder:text-slate-400"
                                                ></textarea>
                                            </div>
                                            <div className="w-32">
                                                <label className="block text-sm font-semibold text-slate-700 dark:text-slate-300 mb-2">Grade Floor</label>
                                                <input
                                                    type="number"
                                                    value={studentGradeFloor}
                                                    onChange={(e) => {
                                                        setStudentGradeFloor(e.target.value);
                                                        safeSetItem(`student_floor_${selectedSubmission.userId}`, e.target.value);
                                                    }}
                                                    placeholder="e.g. 50"
                                                    className="w-full h-20 p-3 text-center text-xl font-black border border-slate-200 dark:border-slate-800 rounded-xl focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 outline-none bg-indigo-50/50 text-indigo-700 dark:text-indigo-400 placeholder:text-indigo-300 placeholder:font-normal placeholder:text-sm"
                                                />
                                            </div>
                                        </div>
                                    </div>

                                    {/* Learned Assignment Rules Panel across Classes */}
                                    <div className="bg-indigo-50/50 dark:bg-indigo-950/30 border border-indigo-100 dark:border-indigo-900/50 rounded-xl p-4 mb-4">
                                        <div className="flex items-center justify-between">
                                            <div className="flex items-center gap-2">
                                                <Sparkles className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
                                                <h4 className="text-xs font-bold text-indigo-900 dark:text-indigo-200 uppercase tracking-wider">
                                                    Learned Rules for "{assignmentName || 'This Assignment'}" ({learnedRules.length})
                                                </h4>
                                                {learnedRules.length > 0 && (
                                                    <span className="text-[10px] font-bold bg-indigo-200 dark:bg-indigo-800 text-indigo-800 dark:text-indigo-200 px-2 py-0.5 rounded-full">
                                                        Active Across All Sections
                                                    </span>
                                                )}
                                            </div>
                                            <button
                                                onClick={() => setShowLearnedRulesPanel(!showLearnedRulesPanel)}
                                                className="text-xs text-indigo-600 dark:text-indigo-400 font-bold hover:underline flex items-center gap-1"
                                            >
                                                {showLearnedRulesPanel ? <><ChevronUp className="w-3.5 h-3.5" /> Hide</> : <><ChevronDown className="w-3.5 h-3.5" /> Show ({learnedRules.length})</>}
                                            </button>
                                        </div>

                                        {showLearnedRulesPanel && (
                                            <div className="mt-3 space-y-2">
                                                {learnedRules.length === 0 ? (
                                                    <p className="text-xs text-slate-500 dark:text-slate-400 italic">No custom grading rules learned yet. Click "Why this grade?" on any student result to teach the AI explicit rules!</p>
                                                ) : (
                                                    <div className="space-y-1.5 max-h-44 overflow-y-auto pr-1">
                                                        {learnedRules.map((rule, idx) => {
                                                            const ruleId = typeof rule === 'string' ? rule : rule.id;
                                                            const ruleText = typeof rule === 'string' ? rule : rule.ruleText;
                                                            const isEditing = editingRuleId === ruleId;

                                                            return (
                                                                <div key={ruleId || idx} className="flex items-center justify-between gap-2 p-2 bg-white dark:bg-slate-900 rounded-lg border border-indigo-100 dark:border-indigo-800/60 text-xs text-slate-800 dark:text-slate-200 shadow-sm">
                                                                    {isEditing ? (
                                                                        <div className="flex-1 flex gap-2">
                                                                            <input
                                                                                type="text"
                                                                                value={editingRuleText}
                                                                                onChange={(e) => setEditingRuleText(e.target.value)}
                                                                                className="flex-1 px-2 py-1 border border-indigo-300 rounded text-xs outline-none bg-white dark:bg-slate-950"
                                                                            />
                                                                            <button onClick={() => handleEditLearnedRule(ruleId, editingRuleText)} className="text-emerald-600 font-bold px-2 py-1 bg-emerald-50 rounded">Save</button>
                                                                            <button onClick={() => setEditingRuleId(null)} className="text-slate-400 px-2 py-1">Cancel</button>
                                                                        </div>
                                                                    ) : (
                                                                        <>
                                                                            <span className="flex-1 font-medium"><span className="text-indigo-600 font-bold mr-1">#{idx + 1}</span> {ruleText}</span>
                                                                            <div className="flex items-center gap-1">
                                                                                <button
                                                                                    onClick={() => { setEditingRuleId(ruleId); setEditingRuleText(ruleText); }}
                                                                                    className="p-1 text-slate-400 hover:text-indigo-600 transition-colors"
                                                                                    title="Edit Rule"
                                                                                >
                                                                                    <Edit2 className="w-3.5 h-3.5" />
                                                                                </button>
                                                                                <button
                                                                                    onClick={() => handleDeleteLearnedRule(ruleId)}
                                                                                    className="p-1 text-slate-400 hover:text-red-600 transition-colors"
                                                                                    title="Delete Rule"
                                                                                >
                                                                                    <Trash2 className="w-3.5 h-3.5" />
                                                                                </button>
                                                                            </div>
                                                                        </>
                                                                    )}
                                                                </div>
                                                            );
                                                        })}
                                                    </div>
                                                )}

                                                <div className="flex gap-2 pt-1">
                                                    <input
                                                        type="text"
                                                        value={newRuleInput}
                                                        onChange={(e) => setNewRuleInput(e.target.value)}
                                                        onKeyDown={(e) => { if (e.key === 'Enter') handleAddLearnedRule(); }}
                                                        placeholder="Add a new custom grading rule manually..."
                                                        className="flex-1 p-2 text-xs border border-indigo-200 dark:border-indigo-800 rounded-lg outline-none bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-200 focus:ring-1 focus:ring-indigo-500"
                                                    />
                                                    <button
                                                        onClick={handleAddLearnedRule}
                                                        disabled={!newRuleInput.trim()}
                                                        className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-xs font-bold transition-all disabled:opacity-50"
                                                    >
                                                        + Add Rule
                                                    </button>
                                                </div>
                                            </div>
                                        )}
                                    </div>

                                    <div>
                                        <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                                            <button type="button" onClick={() => setShowDirections((v) => !v)} className="flex items-center gap-1.5 text-sm font-semibold text-slate-700 dark:text-slate-300">
                                                {showDirections ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
                                                Assignment Directions
                                                {(assignmentDirections || directionsFile) && <span className="text-xs font-bold text-emerald-700 dark:text-emerald-400 bg-emerald-50 dark:bg-emerald-900/40 px-2 py-0.5 rounded">AI uses these</span>}
                                            </button>
                                            <div className="flex items-center gap-2">
                                                <button type="button" onClick={() => loadDirectionsFromClassroom(true)} disabled={directionsStatus === "loading"}
                                                    className="text-xs bg-emerald-50 dark:bg-emerald-900/40 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-100 border border-emerald-200 dark:border-emerald-800 px-2.5 py-1 rounded-lg font-bold flex items-center gap-1 disabled:opacity-60">
                                                    <RefreshCw className={`w-3.5 h-3.5 ${directionsStatus === "loading" ? "animate-spin" : ""}`} />Load from Classroom
                                                </button>
                                                <label className="relative text-xs bg-white dark:bg-slate-800 hover:bg-slate-100 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 px-2.5 py-1 rounded-lg font-bold flex items-center gap-1 cursor-pointer">
                                                    <UploadCloud className="w-3.5 h-3.5 text-indigo-500" />Attach file
                                                    <input type="file" accept=".pdf,image/*,.txt" onChange={handleDirectionsFile} className="absolute inset-0 opacity-0 cursor-pointer" />
                                                </label>
                                            </div>
                                        </div>
                                        {showDirections && (
                                            <>
                                                <textarea
                                                    value={assignmentDirections}
                                                    onChange={(e) => setAssignmentDirections(e.target.value)}
                                                    onPaste={(e) => {
                                                        const file = readImageFromClipboard(e);
                                                        if (!file) return;
                                                        e.preventDefault();
                                                        const reader = new FileReader();
                                                        reader.onloadend = () => setDirectionsFile({ data: String(reader.result).split(",")[1] || "", mimeType: file.type, name: file.name || "Pasted directions.png" });
                                                        reader.readAsDataURL(file);
                                                    }}
                                                    placeholder="What were students asked to do? Paste the directions here, or click Load from Classroom. The AI reads these with your rubric when it grades."
                                                    className="w-full h-28 p-3 text-sm border border-slate-200 dark:border-slate-800 rounded-xl focus:ring-2 focus:ring-emerald-500 outline-none resize-y text-slate-800 dark:text-slate-200 placeholder:text-slate-400 bg-white dark:bg-slate-950"
                                                ></textarea>
                                                <div className="flex flex-wrap items-center gap-2 mt-1 text-xs text-slate-500">
                                                    {directionsFile && (
                                                        <span className="flex items-center gap-1 bg-slate-100 dark:bg-slate-800 px-2 py-1 rounded-lg">
                                                            <FileText className="w-3.5 h-3.5" />{directionsFile.name}
                                                            <button type="button" onClick={() => setDirectionsFile(null)} className="ml-1 text-slate-400 hover:text-red-600" aria-label="Remove directions file"><X className="w-3.5 h-3.5" /></button>
                                                        </span>
                                                    )}
                                                    {directionsStatus && directionsStatus !== "loading" && <span>{directionsStatus}</span>}
                                                </div>
                                            </>
                                        )}
                                    </div>

                                    <div>
                                        <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
                                            <div className="flex items-center gap-2">
                                                <label className="block text-sm font-semibold text-slate-700 dark:text-slate-300">Answer Key / Rubric</label>
                                                <button onClick={handleGenerateRubric} disabled={generatingRubric} className="text-xs bg-indigo-50 dark:bg-indigo-900/40 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-100 border border-indigo-200 dark:border-indigo-800 px-2.5 py-1 rounded-lg font-bold flex items-center gap-1 transition-colors">
                                                    <Sparkles className="w-3.5 h-3.5 text-indigo-600 animate-pulse" />
                                                    {generatingRubric ? "Generating..." : "Generate Rubric with AI"}
                                                </button>
                                                <button onClick={handleSmartGuessRubric} disabled={smartGuessingRubric} className="text-xs bg-purple-50 dark:bg-purple-900/40 text-purple-700 dark:text-purple-300 hover:bg-purple-100 border border-purple-200 dark:border-purple-800 px-2.5 py-1 rounded-lg font-bold flex items-center gap-1 transition-colors" title="AI Smart Guess based on your past rubrics and grading style history">
                                                    <Brain className="w-3.5 h-3.5 text-purple-600 animate-pulse" />
                                                    {smartGuessingRubric ? "Thinking..." : "✨ Smart Guess My Rubric"}
                                                </button>
                                            </div>

                                            <div className="flex flex-wrap items-center gap-2">
                                                <label className={`flex items-center gap-2 text-xs font-bold cursor-pointer px-3 py-1.5 rounded-lg border transition-colors ${generateFeedback ? 'bg-indigo-100 border-indigo-300 text-indigo-800 dark:bg-indigo-900/60 dark:border-indigo-700 dark:text-indigo-300' : 'bg-slate-50 border-slate-200 text-slate-600 dark:bg-slate-900/40 dark:border-slate-800 dark:text-slate-400 hover:bg-slate-100'}`}>
                                                    <input
                                                        type="checkbox"
                                                        checked={generateFeedback}
                                                        onChange={(e) => setGenerateFeedback(e.target.checked)}
                                                        className="w-3.5 h-3.5 text-indigo-600 rounded"
                                                    />
                                                    Generate AI Feedback Note
                                                </label>

                                                <label className="flex items-center gap-2 text-xs font-bold text-indigo-700 dark:text-indigo-400 cursor-pointer bg-indigo-50 dark:bg-indigo-900/40 px-3 py-1.5 rounded-lg border border-indigo-100 dark:border-indigo-800 transition-colors hover:bg-indigo-100 dark:hover:bg-indigo-800/60">
                                                    <input
                                                        type="checkbox"
                                                        checked={useStudentAsKey}
                                                        onChange={(e) => setUseStudentAsKey(e.target.checked)}
                                                        className="w-3.5 h-3.5 text-indigo-600 rounded"
                                                    />
                                                    Use a Student as Key
                                                </label>

                                                <div className="flex gap-1.5">
                                                    <label className={`flex items-center gap-2 text-xs font-bold cursor-pointer px-3 py-1.5 rounded-lg border transition-colors ${bypassMissingWork ? 'bg-amber-100 border-amber-300 text-amber-800 dark:bg-amber-900/60 dark:border-amber-700 dark:text-amber-300' : 'bg-slate-50 border-slate-200 text-slate-600 dark:bg-slate-900/40 dark:border-slate-800 dark:text-slate-400 hover:bg-slate-100'}`}>
                                                        <input
                                                            type="checkbox"
                                                            checked={bypassMissingWork}
                                                            onChange={(e) => setBypassMissingWork(e.target.checked)}
                                                            className="w-3.5 h-3.5 text-amber-600 rounded"
                                                        />
                                                        Missing Work Grade
                                                    </label>
                                                    {bypassMissingWork && (
                                                        <input
                                                            type="number"
                                                            value={missingWorkGrade}
                                                            onChange={(e) => setMissingWorkGrade(e.target.value)}
                                                            className="w-14 p-1 text-center text-sm font-bold border border-amber-200 dark:border-amber-800 rounded-md focus:ring-2 focus:ring-amber-500 outline-none bg-white dark:bg-slate-900 text-amber-900 dark:text-amber-100"
                                                            placeholder="0"
                                                        />
                                                    )}
                                                </div>

                                                <div className="flex gap-1.5">
                                                    <label className={`flex items-center gap-2 text-xs font-bold cursor-pointer px-3 py-1.5 rounded-lg border transition-colors ${applyLatePenalty ? 'bg-red-100 border-red-300 text-red-800 dark:bg-red-900/60 dark:border-red-700 dark:text-red-300' : 'bg-slate-50 border-slate-200 text-slate-600 dark:bg-slate-900/40 dark:border-slate-800 dark:text-slate-400 hover:bg-slate-100'}`}>
                                                        <input
                                                            type="checkbox"
                                                            checked={applyLatePenalty}
                                                            onChange={(e) => setApplyLatePenalty(e.target.checked)}
                                                            className="w-3.5 h-3.5 text-red-600 rounded"
                                                        />
                                                        Late Penalty
                                                    </label>
                                                    {applyLatePenalty && (
                                                        <input
                                                            type="number"
                                                            value={latePenalty}
                                                            onChange={(e) => setLatePenalty(e.target.value)}
                                                            className="w-14 p-1 text-center text-sm font-bold border border-red-200 dark:border-red-800 rounded-md focus:ring-2 focus:ring-red-500 outline-none bg-white dark:bg-slate-900 text-red-900 dark:text-red-100"
                                                            placeholder="10"
                                                        />
                                                    )}
                                                </div>

                                                <div className="flex gap-1.5">
                                                    <label className={`flex items-center gap-2 text-xs font-bold cursor-pointer px-3 py-1.5 rounded-lg border transition-colors ${enableGlobalFloor ? 'bg-emerald-100 border-emerald-300 text-emerald-800 dark:bg-emerald-900/60 dark:border-emerald-700 dark:text-emerald-300' : 'bg-slate-50 border-slate-200 text-slate-600 dark:bg-slate-900/40 dark:border-slate-800 dark:text-slate-400 hover:bg-slate-100'}`}>
                                                        <input
                                                            type="checkbox"
                                                            checked={enableGlobalFloor}
                                                            onChange={(e) => setEnableGlobalFloor(e.target.checked)}
                                                            className="w-3.5 h-3.5 text-emerald-600 rounded"
                                                        />
                                                        Global Floor
                                                    </label>
                                                    {enableGlobalFloor && (
                                                        <input
                                                            type="number"
                                                            value={globalFloor}
                                                            onChange={(e) => setGlobalFloor(e.target.value)}
                                                            className="w-14 p-1 text-center text-sm font-bold border border-emerald-200 dark:border-emerald-800 rounded-md focus:ring-2 focus:ring-emerald-500 outline-none bg-white dark:bg-slate-900 text-emerald-900 dark:text-emerald-100"
                                                            placeholder="50"
                                                        />
                                                    )}
                                                </div>

                                                <div className="flex gap-1.5 items-center" title={`Small gray words students were told to skip. ${TRAP_FAIL_MIN}+ in a submission = copied with Google Lens → grade 0 (you can change it). 1 = warning only.`}>
                                                    <span className={`flex items-center gap-1 text-xs font-bold px-3 py-1.5 rounded-lg border ${trapWords.length ? 'bg-rose-100 border-rose-300 text-rose-800 dark:bg-rose-900/60 dark:border-rose-700 dark:text-rose-300' : 'bg-slate-50 border-slate-200 text-slate-600 dark:bg-slate-900/40 dark:border-slate-800 dark:text-slate-400'}`}>
                                                        🪤 Trap Words{trapWords.length ? ` (${trapWords.length})` : ""}
                                                    </span>
                                                    <input
                                                        type="text"
                                                        value={trapWordsInput}
                                                        onChange={(e) => setTrapWordsInput(e.target.value)}
                                                        placeholder="walrus, pancake, volcano…"
                                                        className="w-56 p-1 px-2 text-sm border border-rose-200 dark:border-rose-800 rounded-md focus:ring-2 focus:ring-rose-500 outline-none bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100"
                                                    />
                                                </div>
                                            </div>
                                        </div>

                                        {useStudentAsKey && (
                                            <div className="bg-indigo-50 dark:bg-indigo-900/20 p-4 rounded-xl border border-indigo-100 dark:border-indigo-800 mt-2 mb-4 space-y-3">
                                                {globalKeyActiveBanner && (
                                                    <div className="bg-indigo-100/80 dark:bg-indigo-900/60 border border-indigo-200 dark:border-indigo-700 text-indigo-900 dark:text-indigo-200 px-3 py-2 rounded-lg text-xs font-bold flex items-center justify-between">
                                                        <span>🌐 Active Master Key: <span className="underline">{globalKeyActiveBanner.studentName}</span> (Carried across all classes for "{assignmentName}")</span>
                                                        <span className="text-[10px] bg-indigo-200 dark:bg-indigo-800 px-2 py-0.5 rounded">All Periods</span>
                                                    </div>
                                                )}
                                                <div className="flex justify-between items-center">
                                                    <label className="block text-xs font-bold text-indigo-800 dark:text-indigo-300 uppercase tracking-wide">Select Master Student</label>
                                                    <label className="flex items-center gap-1.5 text-xs font-bold text-indigo-700 dark:text-indigo-300 cursor-pointer">
                                                        <input
                                                            type="checkbox"
                                                            checked={carryKeyToAllClasses}
                                                            onChange={(e) => setCarryKeyToAllClasses(e.target.checked)}
                                                            className="w-3.5 h-3.5 text-indigo-600 rounded"
                                                        />
                                                        Carry key to all classes with this assignment name
                                                    </label>
                                                </div>
                                                <select
                                                    value={keyStudentId}
                                                    onChange={(e) => handleSelectStudentKey(e.target.value)}
                                                    className="w-full p-2.5 text-sm font-semibold border-2 border-indigo-200 dark:border-indigo-700 rounded-lg focus:ring-2 focus:ring-indigo-500 outline-none bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-200 shadow-sm"
                                                >
                                                    <option value="" disabled>-- Select a student who got 100% --</option>
                                                    {submissions.map(sub => (
                                                        <option key={sub.userId} value={sub.userId}>
                                                            {getMaskedName(sub, submissions.findIndex(s => s.id === sub.id))}
                                                        </option>
                                                    ))}
                                                </select>
                                                <p className="text-xs text-indigo-600 dark:text-indigo-400">Every other student will be graded based on how closely their answers match this selected student's work.</p>
                                            </div>
                                        )}
                                        <textarea
                                            value={rubric}
                                            onChange={(e) => setRubric(e.target.value)}
                                            onPaste={useStudentAsKey ? undefined : handleKeyPaste}
                                            placeholder={useStudentAsKey ? "e.g. Ignore minor spelling mistakes..." : "Paste the answer key here (Ctrl+V). Text, or a screenshot/picture of the key, both work. You can also type the rubric or correct answers."}
                                            className="w-full h-32 p-3 text-sm border border-slate-200 dark:border-slate-800 rounded-xl rounded-b-none border-b-0 focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 outline-none resize-y text-slate-800 dark:text-slate-200 placeholder:text-slate-400"
                                        ></textarea>

                                        <div className="flex gap-3 items-center bg-slate-50 dark:bg-slate-900/50 p-3 rounded-b-xl border border-slate-200 dark:border-slate-800 -mt-1">
                                            {!useStudentAsKey && (
                                                <div className="flex items-center gap-2 shrink-0">
                                                    {rubricFile && (
                                                        <button
                                                            onClick={() => setRubricFile(null)}
                                                            className="text-xs bg-red-100 dark:bg-red-900/40 hover:bg-red-200 dark:hover:bg-red-800 text-red-700 dark:text-red-400 px-3 py-2.5 rounded-lg flex items-center gap-1 font-bold border border-red-200 dark:border-red-800 transition-colors z-10"
                                                            title="Remove attached Answer Key"
                                                        >
                                                            <X className="w-3.5 h-3.5" /> Clear
                                                        </button>
                                                    )}
                                                    <div className="relative">
                                                        <input
                                                            type="file"
                                                            accept="image/*,.pdf"
                                                            onChange={handleFileChange}
                                                            className="absolute inset-0 w-full h-full opacity-0 cursor-pointer z-10"
                                                        />
                                                        <button type="button" className="text-sm bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-300 px-4 py-2.5 rounded-lg flex items-center gap-2 font-semibold border border-slate-300 dark:border-slate-700 transition-colors shadow-sm">
                                                            <UploadCloud className="w-4 h-4 text-indigo-500" />
                                                            <span className="max-w-[150px] truncate">{rubricFile ? rubricFile.name : "Attach File Key"}</span>
                                                        </button>
                                                    </div>
                                                </div>
                                            )}

                                            <div className="flex-1 flex items-center gap-2">
                                                <button
                                                    onClick={handleGradeWithAI}
                                                    disabled={grading || batchGrading}
                                                    className="flex-1 flex items-center justify-center gap-2 bg-indigo-600 hover:bg-indigo-700 text-white py-2.5 px-4 rounded-lg font-bold transition-all disabled:opacity-50 disabled:cursor-not-allowed shadow-sm hover:shadow active:scale-[0.99]"
                                                >
                                                    {grading ? (
                                                        <><div className="animate-spin rounded-full h-4 w-4 border-b-2 border-white"></div> Grading...</>
                                                    ) : (
                                                        <><Sparkles className="w-5 h-5" /> Grade Student</>
                                                    )}
                                                </button>

                                                {batchGrading ? (
                                                    <button
                                                        onClick={() => { stopGradingRef.current = true; }}
                                                        className="flex-1 flex items-center justify-center gap-2 bg-red-100 text-red-700 dark:text-red-400 hover:bg-red-200 py-2.5 px-4 rounded-lg font-bold transition-all shadow-sm hover:shadow active:scale-[0.99]"
                                                    >
                                                        <div className="animate-spin rounded-full h-4 w-4 border-b-2 border-red-700"></div> Stop Grading
                                                    </button>
                                                ) : (
                                                    <button
                                                        onClick={() => {
                                                            if (detectGoogleForm(assignmentInfo)) {
                                                                setShowFormModal(true);
                                                            } else {
                                                                handleGradeAll(false);
                                                            }
                                                        }}
                                                        disabled={grading || loading}
                                                        className="flex-1 flex items-center justify-center gap-2 bg-indigo-100 hover:bg-indigo-200 text-indigo-700 dark:bg-indigo-900/60 dark:text-indigo-400 dark:hover:bg-indigo-800 py-2.5 px-4 rounded-lg font-bold transition-all disabled:opacity-50 disabled:cursor-not-allowed shadow-sm hover:shadow active:scale-[0.99]"
                                                    >
                                                        <ListChecks className="w-5 h-5" /> {Object.keys(batchResults).length > 0 ? "Grade Remaining" : "Grade All"}
                                                    </button>
                                                )}

                                                {Object.keys(batchResults).length > 0 && !batchGrading && (
                                                    <button
                                                        onClick={handleRegradeAll}
                                                        disabled={loading || grading}
                                                        className="flex items-center justify-center gap-2 bg-orange-100 text-orange-700 hover:bg-orange-200 py-2.5 px-4 rounded-lg font-bold transition-all disabled:opacity-50 disabled:cursor-not-allowed shadow-sm hover:shadow active:scale-[0.99]"
                                                        title="Regrade All"
                                                    >
                                                        <RefreshCw className="w-5 h-5" />
                                                    </button>
                                                )}
                                            </div>
                                        </div>
                                    </div>
                                </div>
                            </div>

                            {/* Integrity Check (copy/paste & copying-from-friends clues) */}
                            {!contentLoading && (
                                <IntegrityPanel
                                    key={selectedSubmission.id}
                                    flags={similarityFlags[selectedSubmission.id] || []}
                                    integrity={submissionCacheRef.current[selectedSubmission.id]?.integrity}
                                    nameFor={nameForSubId}
                                    onOpenStudent={openStudentById}
                                />
                            )}

                            {/* AI Feedback Results */}
                            {!aiFeedback && !contentLoading && (
                                <div className="bg-slate-50 dark:bg-slate-900 p-6 rounded-2xl border border-slate-200 dark:border-slate-800 animate-in slide-in-from-bottom-4 duration-300 mt-6">
                                    <h3 className="font-bold text-slate-700 dark:text-slate-300 mb-2">Manual Grade Entry</h3>
                                    <p className="text-sm text-slate-500 dark:text-slate-400 mb-4">This submission is ungraded. You can manually assign a grade bypassing the AI.</p>
                                    <div className="flex items-center gap-3">
                                        <input
                                            type="number"
                                            placeholder="Grade"
                                            onKeyDown={(e) => {
                                                if (e.key === 'Enter') {
                                                    const newGrade = e.target.value;
                                                    if (!newGrade) return;
                                                    setAiFeedback({ grade: newGrade, feedback: "Manually graded by teacher." });
                                                    setBatchResults(prev => ({
                                                        ...prev,
                                                        [selectedSubmission.id]: {
                                                            grade: newGrade,
                                                            feedback: "Manually graded by teacher."
                                                        }
                                                    }));
                                                }
                                            }}
                                            className="text-lg font-bold text-slate-900 dark:text-slate-50 border border-slate-300 rounded inline-block w-24 px-3 py-1 outline-none text-center"
                                        />
                                        <span className="text-xs text-slate-400">Press Enter to save</span>
                                    </div>
                                </div>
                            )}

                            {aiFeedback && (
                                <div className="bg-indigo-50 dark:bg-indigo-900/40 p-6 rounded-2xl border border-indigo-100 animate-in slide-in-from-bottom-4 duration-300 relative overflow-hidden">
                                    <div className="absolute top-0 right-0 w-32 h-32 bg-indigo-200 rounded-full blur-3xl opacity-30 -mr-10 -mt-10 pointer-events-none"></div>
                                    <div className="flex justify-between items-start mb-4 relative z-10">
                                        <h3 className="font-bold text-indigo-900 dark:text-indigo-300 border-b border-indigo-200/50 pb-2 w-full flex items-center justify-between gap-2 flex-wrap">
                                            <div className="flex items-center gap-2">
                                                <CheckCircle2 className="w-5 h-5 text-indigo-600 dark:text-indigo-400" />
                                                AI Evaluation Result
                                            </div>
                                            <div className="flex items-center gap-2 flex-wrap">
                                                <button
                                                    onClick={handleOpenExplainModal}
                                                    className="text-xs bg-indigo-600 hover:bg-indigo-700 text-white font-bold px-3 py-1.5 rounded-lg flex items-center gap-1.5 transition-all shadow-sm hover:shadow active:scale-95 cursor-pointer"
                                                    title="Ask AI to explain step-by-step why it gave this score and teach it new rules"
                                                >
                                                    <HelpCircle className="w-4 h-4 text-indigo-200" /> Why this grade? (Ask AI)
                                                </button>
                                                {aiFeedback.confidence === "low" && (
                                                    <span className="text-xs font-bold bg-amber-100 text-amber-900 dark:bg-amber-900/60 dark:text-amber-200 px-2.5 py-1 rounded-full border border-amber-300 dark:border-amber-700 flex items-center gap-1 shadow-sm">
                                                        🔍 Low AI Confidence (Teacher Review Suggested)
                                                    </span>
                                                )}
                                            </div>
                                        </h3>
                                    </div>

                                    <div className="mb-4 relative z-10">
                                        <div className="flex justify-between items-center mb-1">
                                            <span className="text-xs uppercase tracking-wider font-bold text-indigo-500 block">Final Grade Override</span>
                                            <button onClick={() => {
                                                setAiFeedback(null);
                                                setBatchResults(prev => {
                                                    const next = { ...prev };
                                                    delete next[selectedSubmission.id];
                                                    return next;
                                                });
                                            }} className="text-xs font-bold text-red-500 hover:bg-red-50 dark:hover:bg-red-900/30 px-2 py-1 rounded transition-colors">🗑️ Clear Grade</button>
                                        </div>
                                        <div className="flex items-center gap-3">
                                            <input
                                                type="text"
                                                value={String(aiFeedback.grade).replace(/\/\s*100$/, '')}
                                                onChange={(e) => {
                                                    const newGrade = e.target.value;
                                                    setAiFeedback({ ...aiFeedback, grade: newGrade });
                                                    setBatchResults(prev => ({
                                                        ...prev,
                                                        [selectedSubmission.id]: {
                                                            ...prev[selectedSubmission.id],
                                                            grade: newGrade,
                                                            feedback: prev[selectedSubmission.id]?.feedback || aiFeedback.feedback
                                                        }
                                                    }));
                                                }}
                                                className="text-3xl font-black text-indigo-700 dark:text-indigo-400 bg-white dark:bg-slate-950 border border-indigo-200 focus:border-indigo-600 focus:ring-2 focus:ring-indigo-200 outline-none w-24 rounded-lg text-center shadow-sm py-1"
                                            />
                                            <div className="flex flex-col gap-1 text-indigo-500">
                                                <button onClick={() => {
                                                    const current = parseFloat(aiFeedback.grade) || 0;
                                                    const updated = String(current + 1);
                                                    setAiFeedback({ ...aiFeedback, grade: updated });
                                                    setBatchResults(prev => ({
                                                        ...prev,
                                                        [selectedSubmission.id]: {
                                                            ...prev[selectedSubmission.id],
                                                            grade: updated,
                                                            feedback: prev[selectedSubmission.id]?.feedback || aiFeedback.feedback
                                                        }
                                                    }));
                                                }} className="hover:bg-indigo-100 dark:bg-indigo-900/60 hover:text-indigo-700 dark:text-indigo-400 bg-white dark:bg-slate-950 border border-indigo-100 shadow-sm rounded p-1 transition-colors leading-none font-bold text-lg px-2">▲</button>
                                                <button onClick={() => {
                                                    const current = parseFloat(aiFeedback.grade) || 0;
                                                    const updated = String(Math.max(0, current - 1));
                                                    setAiFeedback({ ...aiFeedback, grade: updated });
                                                    setBatchResults(prev => ({
                                                        ...prev,
                                                        [selectedSubmission.id]: {
                                                            ...prev[selectedSubmission.id],
                                                            grade: updated,
                                                            feedback: prev[selectedSubmission.id]?.feedback || aiFeedback.feedback
                                                        }
                                                    }));
                                                }} className="hover:bg-indigo-100 dark:bg-indigo-900/60 hover:text-indigo-700 dark:text-indigo-400 bg-white dark:bg-slate-950 border border-indigo-100 shadow-sm rounded p-1 transition-colors leading-none font-bold text-lg px-2">▼</button>
                                            </div>
                                        </div>
                                    </div>

                                    <div className="relative z-10">
                                        <span className="text-xs uppercase tracking-wider font-bold text-indigo-500 mb-2 block">Feedback to Student</span>
                                        <div className="bg-white dark:bg-slate-950 p-4 rounded-xl text-sm text-slate-700 dark:text-slate-300 whitespace-pre-wrap shadow-sm border border-indigo-100/50">
                                            {aiFeedback.feedback}
                                        </div>
                                    </div>
                                </div>
                            )}
                        </div>
                    )}
                </div>
            </div>

            {/* Google Form Interceptor Modal */}
            {showFormModal && (
                <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/50 backdrop-blur-sm animate-in fade-in duration-200">
                    <div className="bg-white dark:bg-slate-950 rounded-2xl shadow-xl w-full max-w-md overflow-hidden animate-in zoom-in-95 duration-200">
                        <div className="px-6 py-4 border-b border-slate-200 dark:border-slate-800 flex justify-between items-center bg-indigo-50/50">
                            <h2 className="text-lg font-bold text-indigo-900 dark:text-indigo-300 flex items-center gap-2">
                                <ListChecks className="w-5 h-5 text-indigo-600 dark:text-indigo-400" />
                                Google Form Detected
                            </h2>
                            <button onClick={() => setShowFormModal(false)} className="text-slate-400 hover:text-slate-600 dark:text-slate-300 p-1 rounded-lg transition-colors hover:bg-slate-100 dark:hover:bg-slate-800 dark:bg-slate-800">
                                <X className="w-5 h-5" />
                            </button>
                        </div>

                        <div className="p-6 space-y-4 text-sm text-slate-700 dark:text-slate-300">
                            <div className="flex items-start gap-3 p-3 bg-indigo-50 text-indigo-800 rounded-lg border border-indigo-200/50 dark:bg-indigo-900/30 dark:border-indigo-800 dark:text-indigo-300">
                                <Sparkles className="w-5 h-5 flex-shrink-0 mt-0.5 text-indigo-600 dark:text-indigo-400" />
                                <p>
                                    SmartGraider has verified this assignment contains a Google Form.
                                </p>
                            </div>
                            <p className="font-medium text-slate-900 dark:text-slate-50">
                                <strong>Strictly Auto-Graded Forms:</strong> If your form is exclusively multiple-choice, we will securely bypass AI and import the native grades automatically.
                            </p>
                            <p className="font-medium text-slate-900 dark:text-slate-50">
                                <strong>Mixed Forms (Essays):</strong> If your form contains open-ended questions, AI will specifically grade only those missing sections.
                            </p>
                        </div>

                        <div className="px-6 py-4 bg-slate-50 dark:bg-slate-900 border-t border-slate-200 dark:border-slate-800 flex justify-end gap-3 rounded-b-2xl">
                            <button
                                onClick={() => setShowFormModal(false)}
                                className="px-4 py-2 font-bold text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 transition-colors"
                            >
                                Cancel
                            </button>
                            <button
                                onClick={() => {
                                    setShowFormModal(false);
                                    handleGradeAll(false);
                                }}
                                className="px-5 py-2 font-bold text-white bg-indigo-600 hover:bg-indigo-700 rounded-xl shadow-sm transition-all focus:ring-2 focus:ring-indigo-500 outline-none"
                            >
                                Proceed with AI Guardrails
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* PowerSchool Map Interceptor Modal */}
            {showVideoPaste && (
                <VideoScoresPaste
                    submissions={submissions}
                    maxPoints={assignmentInfo?.maxPoints || 100}
                    onClose={() => setShowVideoPaste(false)}
                    onApply={(results) => { setBatchResults((prev) => ({ ...prev, ...results })); setShowVideoPaste(false); }}
                />
            )}
            {showRosterModal && (
                <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/50 backdrop-blur-sm animate-in fade-in duration-200">
                    <div className="bg-white dark:bg-slate-950 rounded-2xl shadow-xl w-full max-w-md overflow-hidden animate-in zoom-in-95 duration-200">
                        <div className="px-6 py-4 border-b border-slate-200 dark:border-slate-800 flex justify-between items-center bg-indigo-50/50">
                            <h2 className="text-lg font-bold text-indigo-900 dark:text-indigo-300 flex items-center gap-2">
                                <ListChecks className="w-5 h-5 text-indigo-600 dark:text-indigo-400" />
                                Roster Mapping Required
                            </h2>
                            <button onClick={() => setShowRosterModal(false)} className="text-slate-400 hover:text-slate-600 dark:text-slate-300 p-1 rounded-lg transition-colors hover:bg-slate-100 dark:hover:bg-slate-800 dark:bg-slate-800">
                                <X className="w-5 h-5" />
                            </button>
                        </div>

                        <div className="p-6 space-y-4 text-sm text-slate-700 dark:text-slate-300">
                            <div className="flex items-start gap-3 p-3 bg-amber-50 text-amber-800 rounded-lg border border-amber-200/50">
                                <AlertTriangle className="w-5 h-5 flex-shrink-0 mt-0.5 text-amber-600" />
                                <p>
                                    To export an <strong>exact PowerSchool CSV</strong>, SmartGrAIder needs to learn how to map Google Classroom names to your PowerSchool Student Numbers.
                                </p>
                            </div>
                            <p className="font-medium text-slate-900 dark:text-slate-50">
                                Please upload one standard PowerSchool Export CSV for this specific class. You only need to do this once per class!
                            </p>

                            {rosterSetupError && (
                                <div className="p-3 bg-red-50 dark:bg-red-900/30 text-red-600 border border-red-200 dark:border-red-800 rounded-lg text-sm font-semibold">
                                    {rosterSetupError}
                                </div>
                            )}

                            <label className="flex flex-col items-center justify-center w-full h-32 border-2 border-slate-300 dark:border-slate-700 border-dashed rounded-xl cursor-pointer bg-slate-50 dark:bg-slate-900 hover:bg-indigo-50 dark:bg-indigo-900/40 hover:border-indigo-300 transition-colors group relative overflow-hidden">
                                <div className="flex flex-col items-center justify-center pt-5 pb-6 text-slate-500 dark:text-slate-400 group-hover:text-indigo-600 dark:text-indigo-400 transition-colors z-10 p-4 text-center">
                                    <UploadCloud className="w-8 h-8 mb-2" />
                                    <p className="mb-1 text-sm font-bold">Select Roster CSV</p>
                                    <p className="text-xs text-slate-400 group-hover:text-indigo-400">Must be a direct PowerSchool export</p>
                                </div>
                                <input
                                    type="file"
                                    className="hidden"
                                    accept=".csv"
                                    onChange={handleRosterUpload}
                                />
                            </label>
                        </div>
                    </div>
                </div>
            )}
            {/* Google Form Responses CSV Direct Import Modal */}
            {showFormsCsvModal && (
                <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/50 backdrop-blur-sm animate-in fade-in duration-200">
                    <div className="bg-white dark:bg-slate-950 rounded-2xl shadow-xl w-full max-w-md overflow-hidden animate-in zoom-in-95 duration-200">
                        <div className="px-6 py-4 border-b border-slate-200 dark:border-slate-800 flex justify-between items-center bg-indigo-50/50">
                            <h2 className="text-lg font-bold text-indigo-900 dark:text-indigo-300 flex items-center gap-2">
                                <UploadCloud className="w-5 h-5 text-indigo-600 dark:text-indigo-400" />
                                Import Google Form Responses CSV
                            </h2>
                            <button onClick={() => setShowFormsCsvModal(false)} className="text-slate-400 hover:text-slate-600 dark:text-slate-300 p-1 rounded-lg transition-colors hover:bg-slate-100 dark:hover:bg-slate-800">
                                <X className="w-5 h-5" />
                            </button>
                        </div>

                        <div className="p-6 space-y-4 text-sm text-slate-700 dark:text-slate-300">
                            <p className="font-medium">
                                Export your Google Form or linked Google Sheet responses to a <strong>.CSV file</strong> and drop it here.
                            </p>
                            <p className="text-xs text-slate-500">
                                Smartgraider will match students by email or name, extract question prompts & answers, and allow full AI essay grading while keeping auto-graded totals.
                            </p>

                            {formsCsvError && (
                                <div className="p-3 bg-red-50 dark:bg-red-900/30 text-red-600 border border-red-200 dark:border-red-800 rounded-lg text-xs font-semibold">
                                    {formsCsvError}
                                </div>
                            )}

                            <label className="flex flex-col items-center justify-center w-full h-32 border-2 border-slate-300 dark:border-slate-700 border-dashed rounded-xl cursor-pointer bg-slate-50 dark:bg-slate-900 hover:bg-indigo-50 dark:hover:bg-indigo-900/40 hover:border-indigo-300 transition-colors group relative overflow-hidden">
                                <div className="flex flex-col items-center justify-center pt-5 pb-6 text-slate-500 dark:text-slate-400 group-hover:text-indigo-600 transition-colors z-10 p-4 text-center">
                                    <UploadCloud className="w-8 h-8 mb-2 text-indigo-500" />
                                    <p className="mb-1 text-sm font-bold">Select Form Responses CSV</p>
                                    <p className="text-xs text-slate-400">Click to browse or drop CSV file</p>
                                </div>
                                <input
                                    type="file"
                                    className="hidden"
                                    accept=".csv"
                                    onChange={handleFormsCsvUpload}
                                />
                            </label>
                        </div>
                    </div>
                </div>
            )}

            {/* Edpuzzle CSV Direct Import Modal */}
            {showEdpuzzleCsvModal && (
                <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/50 backdrop-blur-sm animate-in fade-in duration-200">
                    <div className="bg-white dark:bg-slate-950 rounded-2xl shadow-xl w-full max-w-md overflow-hidden animate-in zoom-in-95 duration-200">
                        <div className="px-6 py-4 border-b border-slate-200 dark:border-slate-800 flex justify-between items-center bg-violet-50/50">
                            <h2 className="text-lg font-bold text-violet-900 dark:text-violet-300 flex items-center gap-2">
                                <Zap className="w-5 h-5 text-violet-600 dark:text-violet-400" />
                                Import Edpuzzle Gradebook CSV
                            </h2>
                            <button onClick={() => setShowEdpuzzleCsvModal(false)} className="text-slate-400 hover:text-slate-600 dark:text-slate-300 p-1 rounded-lg transition-colors hover:bg-slate-100 dark:hover:bg-slate-800">
                                <X className="w-5 h-5" />
                            </button>
                        </div>

                        <div className="p-6 space-y-4 text-sm text-slate-700 dark:text-slate-300">
                            <p className="font-medium">
                                Download the <strong>CSV Gradebook</strong> directly from Edpuzzle class view and select it below to import scores instantly.
                            </p>
                            <p className="text-xs text-slate-500">
                                Bypasses Google Classroom sync delays. Student grades are matched by name and email automatically.
                            </p>

                            {edpuzzleCsvError && (
                                <div className="p-3 bg-red-50 dark:bg-red-900/30 text-red-600 border border-red-200 dark:border-red-800 rounded-lg text-xs font-semibold">
                                    {edpuzzleCsvError}
                                </div>
                            )}

                            <label className="flex flex-col items-center justify-center w-full h-32 border-2 border-slate-300 dark:border-slate-700 border-dashed rounded-xl cursor-pointer bg-slate-50 dark:bg-slate-900 hover:bg-violet-50 dark:hover:bg-violet-900/40 hover:border-violet-300 transition-colors group relative overflow-hidden">
                                <div className="flex flex-col items-center justify-center pt-5 pb-6 text-slate-500 dark:text-slate-400 group-hover:text-violet-600 transition-colors z-10 p-4 text-center">
                                    <Zap className="w-8 h-8 mb-2 text-violet-500" />
                                    <p className="mb-1 text-sm font-bold">Select Edpuzzle CSV</p>
                                    <p className="text-xs text-slate-400">Click to browse or drop CSV file</p>
                                </div>
                                <input
                                    type="file"
                                    className="hidden"
                                    accept=".csv"
                                    onChange={handleEdpuzzleCsvUpload}
                                />
                            </label>
                        </div>
                    </div>
                </div>
            )}

            {/* Floating Hover Magnified Preview Overlay */}
            {hoveredPreview && (
                <div 
                    className={`fixed z-50 transition-all duration-150 ease-out ${
                        previewSize === 'fullscreen'
                            ? 'inset-4 md:inset-8 flex items-center justify-center bg-slate-950/70 backdrop-blur-md p-4'
                            : ''
                    }`}
                    style={
                        previewSize === 'fullscreen'
                            ? {}
                            : {
                                  left: `${hoveredPreview.x}px`,
                                  top: `${hoveredPreview.y}px`,
                                  width: previewSize === 'large' ? '700px' : '460px',
                                  maxHeight: 'calc(100vh - 40px)',
                              }
                    }
                    onMouseEnter={handlePopoverMouseEnter}
                    onMouseLeave={handlePopoverMouseLeave}
                >
                    <div 
                        className={`bg-white dark:bg-slate-900 border-2 border-indigo-500/80 dark:border-indigo-400/80 rounded-2xl shadow-2xl backdrop-blur-md animate-in fade-in zoom-in-95 duration-150 overflow-hidden flex flex-col ${
                            previewSize === 'fullscreen' ? 'w-full h-full max-w-6xl p-5' : 'p-3.5 max-h-[85vh]'
                        }`}
                    >
                        {/* Header info & controls */}
                        <div className="flex items-center justify-between border-b border-slate-100 dark:border-slate-800 pb-2 mb-2 flex-wrap gap-2">
                            <div className="min-w-0 pr-2 flex-1">
                                <div className="flex items-center gap-2">
                                    <span className="text-[10px] font-extrabold uppercase tracking-wider bg-indigo-100 text-indigo-800 dark:bg-indigo-900/60 dark:text-indigo-300 px-2 py-0.5 rounded-full">
                                        {hoveredPreview.studentName}
                                    </span>
                                    {hoveredPreview.fileId && (
                                        <span className="text-[10px] font-semibold bg-emerald-100 text-emerald-800 dark:bg-emerald-900/50 dark:text-emerald-300 px-2 py-0.5 rounded-full flex items-center gap-1">
                                            <Layers className="w-3 h-3" /> Multi-Page Doc
                                        </span>
                                    )}
                                </div>
                                <p className="text-xs font-bold text-slate-800 dark:text-slate-200 truncate mt-1">
                                    {hoveredPreview.title}
                                </p>
                            </div>

                            {/* View Controls & Size Toggles */}
                            <div className="flex items-center gap-1.5 bg-slate-100 dark:bg-slate-800 p-1 rounded-lg">
                                {/* Mode Selector: Image vs Doc Iframe */}
                                {hoveredPreview.iframeUrl && (
                                    <div className="flex items-center bg-white dark:bg-slate-950 rounded border border-slate-200 dark:border-slate-800 p-0.5 mr-1">
                                        <button
                                            onClick={() => setPreviewMode('image')}
                                            className={`px-2 py-0.5 text-[10px] font-bold rounded flex items-center gap-1 transition-colors ${
                                                previewMode === 'image' 
                                                    ? 'bg-indigo-600 text-white' 
                                                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900'
                                            }`}
                                            title="View High-Res Image Preview"
                                        >
                                            <Image className="w-3 h-3" /> Image
                                        </button>
                                        <button
                                            onClick={() => setPreviewMode('doc')}
                                            className={`px-2 py-0.5 text-[10px] font-bold rounded flex items-center gap-1 transition-colors ${
                                                previewMode === 'doc' 
                                                    ? 'bg-indigo-600 text-white' 
                                                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900'
                                            }`}
                                            title="View Scrollable Multi-Page Document"
                                        >
                                            <FileText className="w-3 h-3" /> Scroll Pages
                                        </button>
                                    </div>
                                )}

                                {/* Zoom Level Buttons (for image mode) */}
                                {previewMode === 'image' && (
                                    <div className="flex items-center gap-0.5 mr-1 border-r border-slate-200 dark:border-slate-700 pr-1">
                                        <button
                                            onClick={() => setPreviewZoom(z => Math.max(1, z - 0.25))}
                                            className="p-1 text-slate-600 dark:text-slate-400 hover:bg-slate-200 dark:hover:bg-slate-700 rounded"
                                            title="Zoom Out"
                                        >
                                            <Minus className="w-3 h-3" />
                                        </button>
                                        <span className="text-[10px] font-bold w-8 text-center text-slate-700 dark:text-slate-300">
                                            {Math.round(previewZoom * 100)}%
                                        </span>
                                        <button
                                            onClick={() => setPreviewZoom(z => Math.min(2.5, z + 0.25))}
                                            className="p-1 text-slate-600 dark:text-slate-400 hover:bg-slate-200 dark:hover:bg-slate-700 rounded"
                                            title="Zoom In"
                                        >
                                            <Plus className="w-3 h-3" />
                                        </button>
                                    </div>
                                )}

                                {/* Size Toggle Buttons */}
                                <button
                                    onClick={handleTogglePreviewSize}
                                    className="px-2 py-1 text-[10px] font-bold text-slate-700 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700 rounded flex items-center gap-1"
                                    title="Toggle Preview Window Size"
                                >
                                    {previewSize === 'normal' && <Maximize2 className="w-3 h-3 text-indigo-500" />}
                                    {previewSize === 'large' && <Maximize2 className="w-3 h-3 text-purple-500" />}
                                    {previewSize === 'fullscreen' && <Minimize2 className="w-3 h-3 text-amber-500" />}
                                    {previewSize === 'normal' ? 'Medium' : previewSize === 'large' ? 'Large' : 'Exit Full'}
                                </button>

                                <button
                                    onClick={() => setHoveredPreview(null)}
                                    className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-200 dark:hover:bg-slate-700 rounded"
                                    title="Close Preview"
                                >
                                    <X className="w-3.5 h-3.5" />
                                </button>
                            </div>
                        </div>

                        {/* Content Area: Image Preview OR Scrollable Iframe Document */}
                        <div className="relative rounded-xl overflow-hidden bg-slate-950 flex-1 min-h-[260px] shadow-inner border border-slate-200 dark:border-slate-800 flex items-center justify-center">
                            {previewMode === 'doc' && hoveredPreview.iframeUrl ? (
                                <iframe
                                    src={hoveredPreview.iframeUrl}
                                    title={hoveredPreview.title}
                                    className="w-full h-full min-h-[450px] border-0 rounded-xl bg-white"
                                    allow="autoplay"
                                />
                            ) : (
                                <div className="w-full h-full overflow-auto max-h-[65vh] p-2 flex items-center justify-center bg-slate-950">
                                    <img
                                        src={hoveredPreview.highResUrl}
                                        alt={hoveredPreview.title}
                                        style={{ transform: `scale(${previewZoom})`, transformOrigin: 'center center' }}
                                        className="max-w-full h-auto object-contain transition-transform duration-150 rounded"
                                        onError={(e) => {
                                            if (e.target.src !== hoveredPreview.url) {
                                                e.target.src = hoveredPreview.url;
                                            }
                                        }}
                                    />
                                </div>
                            )}
                        </div>

                        {/* Footer Info & Instructions */}
                        <div className="mt-2 pt-2 border-t border-slate-100 dark:border-slate-800/60 flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400">
                            <span className="italic flex items-center gap-1">
                                💡 Move cursor into preview to scroll pages | Move cursor away to close
                            </span>
                            {hoveredPreview.alternateLink && (
                                <a
                                    href={hoveredPreview.alternateLink}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="font-semibold text-indigo-600 dark:text-indigo-400 hover:underline flex items-center gap-1"
                                >
                                    <ExternalLink className="w-3 h-3" /> Open in Google Drive
                                </a>
                            )}
                        </div>
                    </div>
                </div>
            )}
            {/* Master Key Override Confirmation Modal */}
            {showKeyOverrideModal && (
                <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/50 backdrop-blur-sm animate-in fade-in duration-200">
                    <div className="bg-white dark:bg-slate-950 rounded-2xl shadow-2xl w-full max-w-md overflow-hidden border border-slate-200 dark:border-slate-800 animate-in zoom-in-95 duration-200">
                        <div className="px-6 py-4 border-b border-slate-200 dark:border-slate-800 flex justify-between items-center bg-indigo-50/50 dark:bg-indigo-900/30">
                            <h2 className="text-lg font-bold text-indigo-900 dark:text-indigo-300 flex items-center gap-2">
                                <AlertTriangle className="w-5 h-5 text-amber-500" />
                                Override Master Key Across Classes?
                            </h2>
                            <button onClick={() => setShowKeyOverrideModal(false)} className="text-slate-400 hover:text-slate-600 dark:text-slate-300 p-1 rounded-lg">
                                <X className="w-5 h-5" />
                            </button>
                        </div>
                        <div className="p-6 space-y-4 text-sm text-slate-700 dark:text-slate-300">
                            <p>
                                A Master Answer Key is currently active for <strong>"{assignmentName}"</strong> across all your class sections.
                            </p>
                            <div className="p-3 bg-amber-50 dark:bg-amber-900/30 border border-amber-200 dark:border-amber-800 rounded-xl text-amber-900 dark:text-amber-200 text-xs font-semibold">
                                Selecting a new student key will <strong>override and replace</strong> the Master Answer Key for all classes sharing the assignment title "{assignmentName}".
                            </div>
                            <p>Do you want to proceed with updating the Master Key across all sections?</p>
                            <div className="flex gap-3 pt-2">
                                <button
                                    onClick={() => confirmAndApplyKey(pendingKeyStudentId)}
                                    className="flex-1 bg-indigo-600 hover:bg-indigo-700 text-white py-2.5 px-4 rounded-xl font-bold transition-all shadow-sm"
                                >
                                    Confirm & Override Key
                                </button>
                                <button
                                    onClick={() => { setShowKeyOverrideModal(false); setPendingKeyStudentId(""); }}
                                    className="px-4 py-2.5 bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 rounded-xl font-bold hover:bg-slate-200 transition-colors"
                                >
                                    Cancel
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            )}

            {/* AI Grade Rationale & Interactive Feedback Modal */}
            {showExplainModal && (
                <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-sm animate-in fade-in duration-200">
                    <div className="bg-white dark:bg-slate-950 rounded-2xl shadow-2xl w-full max-w-2xl max-h-[90vh] flex flex-col overflow-hidden border border-slate-200 dark:border-slate-800 animate-in zoom-in-95 duration-200">
                        <div className="px-6 py-4 border-b border-slate-200 dark:border-slate-800 flex justify-between items-center bg-indigo-600 text-white">
                            <div className="flex items-center gap-2">
                                <Sparkles className="w-5 h-5 text-indigo-200" />
                                <div>
                                    <h2 className="text-base font-bold leading-none">AI Grading Rationale & Learning</h2>
                                    <p className="text-xs text-indigo-200 mt-0.5">
                                        {getMaskedName(selectedSubmission, submissions.findIndex(s => s.id === selectedSubmission?.id))} — Score: {aiFeedback?.grade}/{assignmentInfo?.maxPoints || 100}
                                    </p>
                                </div>
                            </div>
                            <button onClick={() => setShowExplainModal(false)} className="text-indigo-200 hover:text-white p-1 rounded-lg transition-colors">
                                <X className="w-5 h-5" />
                            </button>
                        </div>

                        <div className="p-6 overflow-y-auto space-y-6 flex-1 text-sm text-slate-800 dark:text-slate-200">
                            {explainLoading ? (
                                <div className="flex flex-col items-center justify-center py-12 gap-3 text-slate-500">
                                    <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-indigo-600"></div>
                                    <p className="font-semibold text-sm">Asking AI for step-by-step breakdown...</p>
                                </div>
                            ) : (
                                <div className="space-y-4">
                                    <div className="p-4 bg-indigo-50/70 dark:bg-indigo-950/40 rounded-xl border border-indigo-100 dark:border-indigo-900/60">
                                        <h3 className="text-xs font-bold text-indigo-900 dark:text-indigo-200 uppercase tracking-wider mb-2 flex items-center gap-1.5">
                                            <HelpCircle className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
                                            AI Step-by-Step Rationale:
                                        </h3>
                                        <div className="text-sm whitespace-pre-wrap leading-relaxed font-sans text-slate-800 dark:text-slate-200">
                                            {explainText}
                                        </div>
                                    </div>

                                    {regradeSuccessMsg && (
                                        <div className="p-3 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 rounded-xl text-emerald-900 dark:text-emerald-200 text-xs font-bold flex items-center gap-2 animate-in fade-in duration-200">
                                            <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                                            {regradeSuccessMsg}
                                        </div>
                                    )}

                                    <div className="bg-slate-50 dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800 space-y-3">
                                        <h4 className="font-bold text-slate-900 dark:text-slate-100 text-sm flex items-center gap-1.5">
                                            <MessageSquare className="w-4 h-4 text-indigo-600" />
                                            Teach AI / Correct Grading for this Assignment
                                        </h4>
                                        <p className="text-xs text-slate-500 dark:text-slate-400">
                                            Write back to the AI explaining why it should or shouldn't grade like that (e.g. <em>"Question 2 is correct because 'cell wall' and 'membrane' are synonymous here"</em>). This rule will be learned across all 4 of your classes for this assignment!
                                        </p>
                                        <textarea
                                            value={teacherRuleInput}
                                            onChange={(e) => setTeacherRuleInput(e.target.value)}
                                            placeholder="Explain why the grade should be adjusted or what the AI got wrong..."
                                            className="w-full h-24 p-3 text-sm border border-slate-200 dark:border-slate-800 rounded-xl outline-none focus:ring-2 focus:ring-indigo-500 bg-white dark:bg-slate-950 text-slate-800 dark:text-slate-200 placeholder:text-slate-400 resize-y"
                                        ></textarea>
                                        <div className="flex justify-end gap-3">
                                            <button
                                                onClick={handleSaveRuleAndRegrade}
                                                disabled={savingRuleAndRegrading || !teacherRuleInput.trim()}
                                                className="bg-indigo-600 hover:bg-indigo-700 text-white px-5 py-2.5 rounded-xl font-bold text-xs flex items-center gap-2 transition-all disabled:opacity-50 shadow-sm active:scale-95"
                                            >
                                                {savingRuleAndRegrading ? (
                                                    <><div className="animate-spin rounded-full h-3.5 w-3.5 border-b-2 border-white"></div> Learning Rule & Re-grading...</>
                                                ) : (
                                                    <><Sparkles className="w-4 h-4" /> Save Rule & Re-grade Now</>
                                                )}
                                            </button>
                                        </div>
                                    </div>
                                </div>
                            )}
                        </div>
                        <div className="px-6 py-3 bg-slate-50 dark:bg-slate-900 border-t border-slate-200 dark:border-slate-800 flex justify-end">
                            <button
                                onClick={() => setShowExplainModal(false)}
                                className="px-4 py-2 bg-slate-200 dark:bg-slate-800 hover:bg-slate-300 text-slate-800 dark:text-slate-200 rounded-xl font-bold text-xs transition-colors"
                            >
                                Close
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
}
