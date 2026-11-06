import { storage } from '../firebase';
import { 
  ref, 
  uploadBytesResumable
} from 'firebase/storage';

export const uploadAudioToStorage = async (file: File | Blob, userId: string, recordId: string, fileName?: string): Promise<string> => {
  const actualFileName = fileName || (file instanceof File ? file.name : `live_recording_${Date.now()}.webm`);
  const storagePath = `recordings/${userId}/${recordId}/${actualFileName}`;
  const storageRef = ref(storage, storagePath);
  await uploadBytesResumable(storageRef, file);
  // Return the authorized API audio endpoint instead of an unrestricted public bearer download token
  return `/api/recordings/${recordId}/audio`;
};
