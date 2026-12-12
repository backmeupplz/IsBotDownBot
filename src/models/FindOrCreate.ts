import { AnyParamConstructor } from '@typegoose/typegoose/lib/types'
import { DocumentType } from '@typegoose/typegoose'

// Typegoose 10+ dropped this typing for the mongoose-findorcreate plugin
export default abstract class FindOrCreate {
  declare static findOrCreate: <T extends FindOrCreate>(
    this: AnyParamConstructor<T>,
    condition: object,
    createWith?: object
  ) => Promise<{ doc: DocumentType<T>; created: boolean }>
}
