"use client";

import { ChangeEvent, useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { MAX_PASSPORT_FILE_BYTES, validatePassportPhotoFile } from "@/lib/msme/passport-upload";
import { BUSINESS_SECTORS, BUSINESS_TYPES, NIGERIAN_STATES, STATE_LGAS } from "@/lib/data/registration-options";

const steps = [
  "Business Information",
  "Owner / Contact Information",
  "Location and Sector Information",
  "Association Linkage",
  "KYC / Verification Inputs",
  "Review and Submit",
];

type Props = {
  associations: { id: string; name: string }[];
  onSave: (formData: FormData) => void | Promise<void>;
  initialPassportPhotoUrl?: string | null;
  registrationContext?: { programme?: string; source?: string } | null;
};

export function OnboardingWizard({ associations, onSave, initialPassportPhotoUrl = null, registrationContext = null }: Props) {
  const [step, setStep] = useState(0);
  const [passportPreview, setPassportPreview] = useState(initialPassportPhotoUrl ?? "");
  const [passportPhotoUrl, setPassportPhotoUrl] = useState(initialPassportPhotoUrl ?? "");
  const [passportPhotoPath, setPassportPhotoPath] = useState("");
  const [passportError, setPassportError] = useState("");
  const [isUploadingPassport, setIsUploadingPassport] = useState(false);
  const [selectedState, setSelectedState] = useState("");
  const availableLgas = selectedState ? STATE_LGAS[selectedState] ?? [] : [];
  const progress = useMemo(() => Math.round(((step + 1) / steps.length) * 100), [step]);

  useEffect(() => {
    setPassportPreview(initialPassportPhotoUrl ?? "");
    setPassportPhotoUrl(initialPassportPhotoUrl ?? "");
  }, [initialPassportPhotoUrl]);

  useEffect(() => {
    if (!passportPreview.startsWith("blob:")) return;

    return () => {
      URL.revokeObjectURL(passportPreview);
    };
  }, [passportPreview]);

  const onPassportChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;

    setPassportError("");
    const validationResult = validatePassportPhotoFile(file);

    if (!validationResult.ok) {
      setPassportPhotoUrl("");
      setPassportPhotoPath("");
      setPassportPreview("");
      setPassportError(validationResult.message);
      return;
    }

    const localPreviewUrl = URL.createObjectURL(file);
    setPassportPreview(localPreviewUrl);

    try {
      setIsUploadingPassport(true);
      const uploadFormData = new FormData();
      uploadFormData.append("passport_photo", file);

      const response = await fetch("/api/msme/passport-photo", {
        method: "POST",
        credentials: "include",
        body: uploadFormData,
      });

      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        setPassportPhotoUrl("");
        setPassportPhotoPath("");
        setPassportError(String(payload?.error ?? "Failed to upload passport photo. Please try again."));
        return;
      }

      setPassportPhotoUrl(String(payload.publicUrl ?? ""));
      setPassportPhotoPath(String(payload.uploadPath ?? ""));
      setPassportError("");
    } catch {
      setPassportPhotoUrl("");
      setPassportPhotoPath("");
      setPassportError("Failed to upload passport photo. Please check your connection and retry.");
    } finally {
      setIsUploadingPassport(false);
    }
  };

  return (
    <form action={onSave} className="space-y-6 rounded-xl border bg-white p-6 shadow-sm">
      <input type="hidden" name="currentStep" value={steps[step]} />
      <input type="hidden" name="passport_photo_url" value={passportPhotoUrl} />
      <input type="hidden" name="passport_photo_path" value={passportPhotoPath} />
      <input type="hidden" name="programme" value={registrationContext?.programme ?? ""} />
      <input type="hidden" name="source" value={registrationContext?.source ?? ""} />

      <div>
        {registrationContext?.programme === "lcdbo" && (
          <p className="mb-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm font-semibold text-amber-900">
            LCDBO registration context is attached to this business profile.
          </p>
        )}
        <p className="text-sm font-semibold uppercase tracking-wide text-emerald-700">Complete your MSME profile</p>
        <h2 className="text-2xl font-bold text-slate-900">{steps[step]}</h2>
        <div className="mt-3 h-2 overflow-hidden rounded-full bg-slate-100">
          <div className="h-full bg-emerald-600 transition-all" style={{ width: `${progress}%` }} />
        </div>
        <p className="mt-2 text-xs text-slate-500">Step {step + 1} of {steps.length} • {progress}% completed</p>
      </div>

      <section className="grid gap-4 md:grid-cols-2">
        {step === 0 && (
          <>
            <input name="business_name" required className="rounded border px-3 py-2" placeholder="Business Name" />
            <select name="business_type" required defaultValue="" className="rounded border bg-white px-3 py-2">
              <option value="" disabled>Select Business Type</option>
              {BUSINESS_TYPES.map((type) => <option key={type} value={type}>{type}</option>)}
            </select>
            <input name="rc_number" className="rounded border px-3 py-2" placeholder="Registration Number" />
            <input name="year_started" className="rounded border px-3 py-2" placeholder="Year Started" />
          </>
        )}
        {step === 1 && (
          <>
            <input name="owner_name" required className="rounded border px-3 py-2" placeholder="Owner Full Name" />
            <input name="contact_phone" className="rounded border px-3 py-2" placeholder="Phone Number" />
            <input name="contact_email" type="email" className="rounded border px-3 py-2" placeholder="Email" />
            <input name="contact_title" className="rounded border px-3 py-2" placeholder="Designation" />
            <div className="space-y-2 md:col-span-2">
              <label className="block text-xs font-medium uppercase tracking-wide text-slate-600">Passport Photograph</label>
              <input
                type="file"
                name="passport_photo"
                accept="image/jpeg,image/png,image/webp"
                className="rounded border px-3 py-2 text-sm"
                onChange={onPassportChange}
              />
              <p className="text-xs text-slate-500">
                Optional. Upload JPG, PNG, or WEBP. Maximum size: {Math.floor(MAX_PASSPORT_FILE_BYTES / (1024 * 1024))}MB.
              </p>
              {isUploadingPassport && <p className="text-xs text-slate-500">Uploading passport photo…</p>}
              {passportError && <p className="text-xs text-rose-600">{passportError}</p>}
              {passportPreview && <img src={passportPreview} alt="Passport preview" className="h-20 w-20 rounded-lg border object-cover" />}
            </div>
          </>
        )}
        {step === 2 && (
          <>
            <select
              name="state"
              required
              value={selectedState}
              onChange={(event) => setSelectedState(event.target.value)}
              className="rounded border bg-white px-3 py-2"
            >
              <option value="" disabled>Select State</option>
              {NIGERIAN_STATES.map((state) => <option key={state} value={state}>{state}</option>)}
            </select>
            <select name="lga" required defaultValue="" disabled={!selectedState} className="rounded border bg-white px-3 py-2 disabled:bg-slate-100">
              <option value="" disabled>{selectedState ? "Select LGA" : "Select a state first"}</option>
              {availableLgas.map((lga) => <option key={lga} value={lga}>{lga}</option>)}
            </select>
            <select name="sector" required defaultValue="" className="rounded border bg-white px-3 py-2">
              <option value="" disabled>Select Sector</option>
              {BUSINESS_SECTORS.map((sector) => <option key={sector} value={sector}>{sector}</option>)}
            </select>
            <input name="address" className="rounded border px-3 py-2" placeholder="Registered Address" />
          </>
        )}
        {step === 3 && (
          <>
            <select name="association_id" className="rounded border px-3 py-2 md:col-span-2">
              <option value="">Select Association</option>
              {associations.map((association) => (
                <option key={association.id} value={association.id}>{association.name}</option>
              ))}
            </select>
          </>
        )}
        {step === 4 && (
          <>
            <input name="nin" className="rounded border px-3 py-2" placeholder="NIN" />
            <input name="bvn" className="rounded border px-3 py-2" placeholder="BVN" />
            <input name="cac_number" className="rounded border px-3 py-2" placeholder="CAC Number" />
            <input name="tin" className="rounded border px-3 py-2" placeholder="TIN" />
          </>
        )}
        {step === 5 && (
          <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-4 text-sm text-emerald-800 md:col-span-2">
            Review your information and choose <strong>Save Draft</strong> or <strong>Submit Final</strong>.
            Automated CAC, NIN, BVN, and TIN validation runs immediately at save time.
          </div>
        )}
      </section>

      <div className="flex flex-wrap justify-between gap-3">
        <div className="space-x-2">
          <Button type="button" variant="secondary" onClick={() => setStep((s) => Math.max(0, s - 1))}>
            Previous
          </Button>
          <Button type="button" onClick={() => setStep((s) => Math.min(steps.length - 1, s + 1))}>
            Next
          </Button>
        </div>
        <div className="space-x-2">
          <Button name="intent" value="draft" variant="secondary" disabled={isUploadingPassport}>Save Draft</Button>
          <Button name="intent" value="submit" disabled={isUploadingPassport}>Submit Final</Button>
        </div>
      </div>
    </form>
  );
}
