import { NextResponse } from "next/server";
import { GoogleGenAI } from "@google/genai";
import { recordUsage } from "@/lib/usage";
import { getServerSession } from "next-auth/next";
import { authOptions } from "../auth/[...nextauth]/route";

export const maxDuration = 60; // 60 seconds timeout (maximum for Vercel Free tier)
export const dynamic = 'force-dynamic';

// For this prototype we're creating a mock "database" of student metadata
// In a real application, this would be an actual database table keyed by student ID/email
const MOCK_STUDENT_METADATA = {
    // We'll use a generic fallback for the prototype since we don't have real IDs yet
    "default": "This student occasionally struggles with run-on sentences. Be encouraging but firm on grammar."
};

export async function POST(request) {
    try {
        // ─── Security: Check Session ───
        const session = await getServerSession(authOptions);
        if (!session || !session.user?.email) {
            return NextResponse.json({ error: "Unauthorized. Please log in to grade assignments." }, { status: 401 });
        }

        const body = await request.json();
        const { submissionText, rubric, strictness, studentId, studentNotes, rubricFile, studentFile, studentFiles, generateFeedback = false, maxPoints = 100, pastExemplars = [], learnedRules = [], assignmentInstructions = "", instructionsFile = null } = body;
        const directions = String(assignmentInstructions || "").slice(0, 20000).trim();

        if (!submissionText) {
            return NextResponse.json({ error: "No submission text provided" }, { status: 400 });
        }

        // Initialize Gemini (Requires GEMINI_API_KEY in .env)
        if (!process.env.GEMINI_API_KEY) {
            return NextResponse.json({ error: "Missing Gemini API Key. Please add it to your .env.local file." }, { status: 500 });
        }

        const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
        const studentContext = studentNotes || "No specific instructions provided for this student.";

        let learnedRulesSection = "";
        if (Array.isArray(learnedRules) && learnedRules.length > 0) {
            learnedRulesSection = `\n\n**TEACHER LEARNED RULES & DIRECT CORRECTIONS (MUST FOLLOW STRICTLY OVERWRITING GENERIC CRITERIA):**\nThe teacher has established explicit rules and grading corrections for this specific assignment across all their classes. YOU MUST FOLLOW THESE RULES WITH HIGHEST PRIORITY:\n` +
            learnedRules.map((r, idx) => `[Learned Rule ${idx + 1}]: ${typeof r === 'string' ? r : r.ruleText}`).join("\n");
        }

        let exemplarsSection = "";
        if (Array.isArray(pastExemplars) && pastExemplars.length > 0) {
            exemplarsSection = `\n\n**TEACHER MANUAL GRADE ADJUSTMENTS & EXEMPLARS FROM PREVIOUS STUDENTS/CLASSES:**\nThe teacher has previously reviewed and manually adjusted grades for this assignment. Use these actual teacher decisions to calibrate your strictness, partial credit decisions, and grading style:\n` +
            pastExemplars.slice(0, 6).map((ex, idx) => `[Teacher Example ${idx + 1}]:\nStudent Text Snippet: "${ex.textSnippet || 'N/A'}"\nTeacher Assigned Grade: ${ex.grade}${ex.feedback ? `\nTeacher Feedback/Note: "${ex.feedback}"` : ''}`).join("\n\n");
        }

        // Construct the Prompt and System Instructions
        const systemInstruction = `
You are an expert high school teacher grading an assignment. You will evaluate the student's submission based on the provided rubric.

${directions || instructionsFile ? `**ASSIGNMENT DIRECTIONS (what the students were told to do):**
${directions || "(See the attached directions file.)"}
Use these directions to understand what a complete submission must include. Check that the student did every required part. The rubric/answer key below decides the points.

` : ""}**TEACHER INSTRUCTIONS / RUBRIC:**
${rubric || "No specific rubric provided. Evaluate for general high school level clarity, accuracy, and grammar."}
${learnedRulesSection}
${exemplarsSection}

**STUDENT CONTEXT (Keep this in mind for your feedback tone):**
${studentContext}

**GRADING STRICTNESS (1-10 Scale, 1 is easiest, 10 is hardest):**
The teacher has requested a strictness level of: ${strictness}/10. 
If the strictness is low, be very lenient and round up grades. If the strictness is high, be highly critical of minor errors.

**SUBMISSION LENGTH & EFFORT AWARENESS:**
Evaluate whether the student's submission text reflects genuine effort and completeness relative to typical expectations. If an assignment expects multi-paragraph or detailed responses and the submission is only 1-2 short sentences or low effort, deduct points accordingly for lack of thoroughness.

**EVALUATION REASONING & CONFIDENCE:**
Analyze the submission step-by-step against each requirement. Assess your confidence in grading this submission. Set confidence to "high" if clear, "medium" if partially ambiguous or minor format issues exist, or "low" if the text is blurry, truncated, or highly ambiguous.

**CRITICAL MISSING WORK POLICY (READ CAREFULLY):**
You MUST first determine if the student submitted any actual work. 
If the STUDENT SUBMISSION is "Empty document or non-text attachment." OR if the attached binary file (like a PDF or image) is completely blank, contains only empty grids, has no text, or shows no meaningful attempt at the assignment, you MUST give the student a grade of exactly 0. 
DO NOT grade them against the answer key if they submitted nothing. A blank file is a 0. Do NOT give a 100 for a blank document!

**MIXED FORMAT GOOGLE FORMS (CRITICAL SCORING LOGIC):**
If the submission begins with "!!! ATTENTION AI GRADER: MIXED FORMAT GOOGLE FORM !!!", this form has BOTH auto-graded multiple-choice AND manual-grade essay questions.
1. The auto-graded questions are ALREADY SCORED — ignore them completely.
2. Your job is to evaluate ONLY the questions marked [AI INSTRUCTION FOR THIS QUESTION] in the submission.
3. Grade each essay question using the teacher's rubric and assign it a raw point score.
4. Sum all your essay raw scores into one total number.
5. Return ONLY that raw essay total as "suggested_grade". Do NOT add the auto-graded points. Do NOT calculate a percentage. The system applies the final formula automatically.

**COMPLETION GRADING & MULTI-PAGE FILES:**
Look at EVERY page of the student's file, not just the first. If the teacher grades for completion (or the rubric is mostly about filling things in), the score must reflect HOW MUCH was completed: count the blanks/questions across all pages and give partial credit in proportion to the share the student actually answered. A worksheet with a whole page left blank is NOT complete and must not get full credit.

**YOUR TASK:**
Evaluate the submission. You must return your evaluation strictly in JSON format.

IF the submission is a MIXED FORMAT GOOGLE FORM (it begins with "!!! ATTENTION AI GRADER..."):
Return the raw essay total sum as instructed above. DO NOT normalize this to ${maxPoints}.

IF the submission is a REGULAR DOCUMENT OR OTHER FILE:
The assignment is worth a maximum of ${maxPoints} points. You MUST calculate and return the final numeric score proportionally scaled out of ${maxPoints}. 
Make sure your "suggested_grade" natively matches the ${maxPoints} point scale (for example, if they got everything right, return ${maxPoints}). Do NOT treat the grade as a generic percentage unless maxPoints is 100.

${generateFeedback 
    ? `- Include a "suggested_grade" key with your final numeric score.\n- Include a "feedback_text" key with a paragraph of constructive feedback directly to the student.\n- Include a "confidence" key ("high", "medium", or "low").`
    : `- Include a "suggested_grade" key and a "confidence" key ("high", "medium", or "low").`
}
`;

        const userPrompt = `
=========================================
--- START OF ACTUAL STUDENT SUBMISSION ---
=========================================

TEXT SUBMISSION:
"${submissionText}"

(If a binary file was attached, it has been provided to you alongside this text as a document context. Please read it to grade the assignment.)

CRITICAL REMINDER: Look closely at the student's file and text. If both are completely blank, unreadable, or show no attempt at the assignment, YOU MUST RETURN EXACTLY 0. DO NOT grade the Master Answer Key instead!

=========================================
--- END OF STUDENT SUBMISSION ---
=========================================
`;


        const sanitizeMimeType = (mime) => {
            if (!mime || mime === 'application/octet-stream') return 'image/png';
            if (mime.includes('png')) return 'image/png';
            if (mime.includes('jpeg') || mime.includes('jpg')) return 'image/jpeg';
            if (mime.includes('webp')) return 'image/webp';
            if (mime.includes('pdf')) return 'application/pdf';
            if (mime.startsWith('image/')) return 'image/png';
            return mime;
        };

        const isValidBase64Data = (dataStr) => {
            if (!dataStr || typeof dataStr !== 'string') return false;
            const clean = dataStr.trim();
            if (clean.startsWith("See attached") || clean.startsWith("Empty document") || clean.startsWith("Error:") || clean.startsWith("Unmatched")) return false;
            // Base64 image/file data is long (at least 100 chars) and contains base64 encoding characters
            return clean.length > 100 && /^[A-Za-z0-9+/=\r\n]+$/.test(clean);
        };

        let contentsData = [userPrompt];
        // Student work goes first and every file is labeled, so the AI never mixes up the student's
        // worksheet with the (often identical-looking) blank directions/answer-key copies.
        const studentParts = [];
        if (Array.isArray(studentFiles) && studentFiles.length > 0) {
            for (const sf of studentFiles) {
                if (sf && sf.data && isValidBase64Data(sf.data)) studentParts.push(sf);
            }
        } else if (studentFile && studentFile.data && isValidBase64Data(studentFile.data)) {
            studentParts.push(studentFile);
        }
        studentParts.forEach((sf, i) => {
            contentsData.push(`=== FILE: THE STUDENT'S SUBMITTED WORK${studentParts.length > 1 ? ` (part ${i + 1} of ${studentParts.length})` : ""} — GRADE THIS FILE. Any typed or handwritten text on it (including colored text from Kami) is the student's answer. ===`);
            contentsData.push({ inlineData: { data: sf.data.trim(), mimeType: sanitizeMimeType(sf.mimeType) } });
        });
        if (rubricFile && rubricFile.data && isValidBase64Data(rubricFile.data)) {
            contentsData.push("=== FILE: THE TEACHER'S ANSWER KEY / RUBRIC (NOT student work) ===");
            contentsData.push({ inlineData: { data: rubricFile.data.trim(), mimeType: sanitizeMimeType(rubricFile.mimeType) } });
        }
        if (instructionsFile && instructionsFile.data && isValidBase64Data(instructionsFile.data)) {
            contentsData.push("=== FILE: THE BLANK ASSIGNMENT / DIRECTIONS the teacher handed out (NOT student work). Compare: the student's file above is their own copy of this, with their answers added. ===");
            contentsData.push({ inlineData: { data: instructionsFile.data.trim(), mimeType: sanitizeMimeType(instructionsFile.mimeType) } });
        }
        if (studentParts.length > 0) {
            contentsData.push(`Reminder: the student DID submit a file (the first file above). Grade what is written on it.`);
        }

        const responseSchema = {
            type: "object",
            properties: {
                suggested_grade: {
                    type: "string",
                    description: "The numeric score earned."
                },
                confidence: {
                    type: "string",
                    description: "AI confidence level: high, medium, or low."
                },
                ...(generateFeedback ? {
                    feedback_text: {
                        type: "string",
                        description: "Constructive feedback for the student."
                    }
                } : {})
            },
            required: ["suggested_grade"]
        };

        // Call Gemini 2.5 Flash with Robust Exponential Backoff Retry Logic
        let response;
        let retries = 0;
        const maxRetries = 4;
        let lastError;
        
        while (retries < maxRetries) {
            try {
                response = await ai.models.generateContent({
                    model: 'gemini-2.5-flash',
                    contents: contentsData,
                    config: {
                        systemInstruction: systemInstruction,
                        responseMimeType: "application/json",
                        responseSchema: responseSchema,
                        temperature: 0.1
                    }
                });
                await recordUsage({ email: session.user.email, route: "grade", response });
                break;
            } catch (apiErr) {
                lastError = apiErr;
                retries++;
                const backoffMs = Math.pow(2, retries) * 1000; // 2s, 4s, 8s, 16s
                console.log(`Gemini API call failed (Attempt ${retries}/${maxRetries}). Retrying in ${backoffMs}ms...`, apiErr.message);
                if (retries >= maxRetries) throw lastError;
                await new Promise(resolve => setTimeout(resolve, backoffMs));
            }
        }

        // Parse the JSON string
        let parsedResult;
        try {
            const textValue = typeof response.text === 'function' ? response.text() : response.text;
            parsedResult = JSON.parse(textValue);
        } catch (parseError) {
            const textValue = typeof response.text === 'function' ? response.text() : response.text;
            console.error("Failed to parse Gemini JSON:", textValue, parseError);
            return NextResponse.json({ error: "AI returned a malformed response." }, { status: 500 });
        }

        // One line per grade so problems can be traced in the Vercel logs (no student names or text)
        console.log(`[grade] parts sent: ${contentsData.map(c => typeof c === "string" ? "text" : `${c.inlineData?.mimeType}:${Math.round((c.inlineData?.data?.length || 0) * 0.75 / 1024)}KB`).join(", ")} -> grade ${parsedResult.suggested_grade}, confidence ${parsedResult.confidence || "?"}`);
        return NextResponse.json({
            grade: parsedResult.suggested_grade,
            feedback: parsedResult.feedback_text,
            confidence: parsedResult.confidence || "high"
        });

    } catch (error) {
        console.error("Gemini Grading Error:", error);
        return NextResponse.json({ error: "Failed to generate AI grade", details: error.message, stack: error.stack }, { status: 500 });
    }
}
